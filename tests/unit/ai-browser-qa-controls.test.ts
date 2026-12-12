import { createHash, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer, request as httpRequest } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';
import { createOpcServer } from '../../apps/server/src/app.js';
import {
  ExternalMcpManager,
  HttpModelGateway,
  MAGPIE_CODEX_MODELS,
  ManagedMcpGateway,
  buildPricingMapFromCatalog,
  type McpGatewayPort,
  type McpToolCallRequest,
  type McpToolDescriptor,
  type ModelGatewayPort,
  type ModelStreamEvent,
} from '../../packages/gateway/src/index.js';
import type { CommandBus } from '../../packages/kernel/src/index.js';
import {
  OpcError,
  companyId,
  envelopeId,
  nonNegativeMicroUsd,
  principalId,
  stepId,
  taskId,
} from '../../packages/shared/src/index.js';
import {
  ALL_AI_QA_GOAL_IDS,
  ALL_NAMED_QA_ROUTES,
  CORE_AI_QA_GOAL_IDS,
  DEEP_AI_QA_GOAL_IDS,
  DEFAULT_MULTI_GOAL_MAX_BUDGET_MICRO_USD,
  DEFAULT_SINGLE_GOAL_MAX_BUDGET_MICRO_USD,
  assertAllObservedPagesVerifiedWithScreenshots,
  buildQaMcpIsolationPolicy,
  classifyObservedPageCoverageRoute,
  computeNormalizedMainContentHash,
  computePngSha256Hex,
  correlateLiveObservedPagesAndScreenshots,
  createScopedExternalMcpFetchFn,
  doesFindingPageMatchBoundScreenshot,
  enforcePostHarnessMeteringOrPersistPartialEvidence,
  evaluateDeterministicSnapshotUxRules,
  extractAiBrowserQaSessionAccounting,
  formatDiscoveredToolDescriptorsForPrompt,
  formatObservationLedgerForPrompt,
  isVerifiedGeneralInboxHubSnapshot,
  parseAccessibilitySnapshotElements,
  parseAiBrowserQaCliArgs,
  parseAndValidateLiveQaOutput,
  parseRouterFaithfulPageIdentity,
  parseSnapshotPageInfo,
  reviewQaFindingsIndependently,
  runAiBrowserQaSession,
  runAiBrowserQaSuite,
  sanitizeTmpDirPaths,
  startEphemeralLoopbackMcpServer,
  toPortablePath,
  verifyObservedRouteMainContent,
  wrapAiBrowserQaSessionError,
  writeReviewedFindingsArtifacts,
  type AiBrowserQaRunResult,
  type BoundQaScreenshot,
  type CoreAiQaGoalId,
  type ObservedQaRouteId,
  type ObservedVisitedPage,
  type SavedQaScreenshot,
} from '../../scripts/ai-browser-qa.js';
import {
  findActionableRecoveryControlInMainView,
  hasRealOpsAgentsOperatingData,
  hasRealOpsExecutionOperatingData,
  hasValidCanonicalHashRouteShape,
  verifyGoalADeliverableUiEvidence,
  verifyGoalADeliverablesPreviewControlsUi,
  verifyGoalBPostAnswerUi,
  verifyGoalCApprovalHistoryUi,
  verifyGoalDUiEvidence,
  verifyGoalEFixSurfacesUi,
  verifyGoalEUiEvidence,
  verifyGoalFCapabilitiesUiEvidence,
  verifyGoalFEvolutionEmptyGuidanceUi,
  verifyGoalGPostRevisionUi,
  verifyGoalGRevisionState,
  verifyGoalGStateAndUi,
  verifyGoalHStateAndUi,
  verifyGoalIRecoveryStateAndUi,
  verifyGoalJStateAndUi,
  verifyGoalKStateAndUi,
  type BoundPageWithText,
} from '../../scripts/ai-browser-qa-goals.js';
import { startLoopbackAllowlistProxy } from '../browser/fixtures/loopback-proxy.js';
import { startIsolatedOpcBrowserApp } from '../browser/fixtures/opc-test-app.js';
import {
  CANONICAL_BROWSER_QA_TOOLS,
  MAX_IMAGE_INPUT_TOKENS_PER_IMAGE,
  MeteredLiveQaModelGateway,
  PROVIDER_INJECTED_INPUT_TOKEN_BOUNDS,
  RecordingMcpGateway,
  createLiveVisionPrepareModelRequest,
  estimateImageInputTokensFromBytes,
  estimatePreparedInputTokens,
  resolveProviderInjectedInputTokenBound,
  type RecordedMcpCallEntry,
} from '../browser/fixtures/playwright-mcp-launch.js';

function buildCanonicalFakeTools(qaServerId: string): McpToolDescriptor[] {
  const schemasByRemote: Record<string, Record<string, unknown>> = {
    browser_navigate: {
      type: 'object',
      properties: { url: { type: 'string' } },
      required: ['url'],
    },
    browser_snapshot: {
      type: 'object',
      properties: {
        target: { type: 'string' },
        filename: { type: 'string' },
        depth: { type: 'number' },
        boxes: { type: 'boolean' },
      },
    },
    browser_click: {
      type: 'object',
      properties: {
        element: { type: 'string' },
        target: { type: 'string' },
        doubleClick: { type: 'boolean' },
        button: { type: 'string', enum: ['left', 'right', 'middle'] },
      },
      required: ['target'],
    },
    browser_type: {
      type: 'object',
      properties: {
        element: { type: 'string' },
        target: { type: 'string' },
        text: { type: 'string' },
        submit: { type: 'boolean' },
        slowly: { type: 'boolean' },
      },
      required: ['target', 'text'],
    },
    browser_fill_form: {
      type: 'object',
      properties: {
        fields: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              target: { type: 'string' },
              name: { type: 'string' },
              type: { type: 'string' },
              value: { type: 'string' },
            },
            required: ['target', 'name', 'type', 'value'],
          },
        },
      },
      required: ['fields'],
    },
    browser_select_option: {
      type: 'object',
      properties: {
        element: { type: 'string' },
        target: { type: 'string' },
        values: { type: 'array', items: { type: 'string' } },
      },
      required: ['target', 'values'],
    },
    browser_press_key: {
      type: 'object',
      properties: { key: { type: 'string' } },
      required: ['key'],
    },
    browser_resize: {
      type: 'object',
      properties: { width: { type: 'number' }, height: { type: 'number' } },
      required: ['width', 'height'],
    },
    browser_take_screenshot: {
      type: 'object',
      properties: {
        type: { type: 'string', enum: ['png', 'jpeg', 'webp'] },
        filename: { type: 'string' },
        fullPage: { type: 'boolean' },
      },
    },
    browser_wait_for: {
      type: 'object',
      properties: {
        time: { type: 'number' },
        text: { type: 'string' },
        textGone: { type: 'string' },
      },
    },
    browser_navigate_back: {
      type: 'object',
      properties: {},
    },
  };

  return CANONICAL_BROWSER_QA_TOOLS.map((remote) => ({
    name: `mcp.${qaServerId}.${remote}`,
    description: `Canonical tool ${remote}`,
    riskTier: 'T1' as const,
    idempotent: remote === 'browser_snapshot' || remote === 'browser_take_screenshot',
    inputSchema: schemasByRemote[remote] ?? { type: 'object', properties: {} },
  }));
}

describe('AI Browser QA Security, Proxy & Live Metering Controls (Unit)', () => {
  it('enforces one exact allowlist on RecordingMcpGateway discovery and dispatch and tracks remoteIsError', async () => {
    const delegateCalls: McpToolCallRequest[] = [];
    const qaServerId = 'qa_browser';
    const fixtureOrigin = 'http://127.0.0.1:41234';

    const fakeTools: readonly McpToolDescriptor[] = [
      ...buildCanonicalFakeTools(qaServerId),
      {
        name: `mcp.${qaServerId}.browser_evaluate`,
        description: 'Evaluate arbitrary JS',
        riskTier: 'T2',
        idempotent: false,
        inputSchema: { type: 'object', properties: { function: { type: 'string' } } },
      },
      {
        name: 'text.dedupe_lines',
        description: 'Tenant-visible global tool outside QA allowlist',
        riskTier: 'T0',
        idempotent: true,
        inputSchema: { type: 'object', properties: {} },
      },
    ];

    const delegate: McpGatewayPort = {
      listTools: async () => [...fakeTools],
      callTool: async (req) => {
        delegateCalls.push(req);
        if (req.toolName === `mcp.${qaServerId}.browser_snapshot`) {
          return {
            callId: req.callId,
            toolName: req.toolName,
            output: { text: 'Error: element detached', isError: true, contentCount: 1 },
            isError: false,
            durationMs: 1,
            costMicroUsd: nonNegativeMicroUsd(0n),
          };
        }
        return {
          callId: req.callId,
          toolName: req.toolName,
          output: { text: 'navigated ok', isError: false, contentCount: 1 },
          isError: false,
          durationMs: 1,
          costMicroUsd: nonNegativeMicroUsd(0n),
        };
      },
    };

    const recorder = new RecordingMcpGateway({
      delegate,
      qaServerId,
      fixtureOrigin,
    });

    const listed = await recorder.listTools();
    expect(listed.map((t) => t.name)).toEqual(
      CANONICAL_BROWSER_QA_TOOLS.map((remote) => `mcp.${qaServerId}.${remote}`),
    );
    expect(listed.map((t) => t.name)).not.toContain(`mcp.${qaServerId}.browser_evaluate`);
    expect(listed.map((t) => t.name)).not.toContain('text.dedupe_lines');

    await expect(
      recorder.callTool({
        callId: 'call-eval-denied',
        toolName: `mcp.${qaServerId}.browser_evaluate`,
        arguments: { function: '() => sessionStorage.getItem("opc_founder_token")' },
      }),
    ).rejects.toMatchObject({ name: 'OpcError', code: 'FORBIDDEN' });

    await expect(
      recorder.callTool({
        callId: 'call-global-denied',
        toolName: 'text.dedupe_lines',
        arguments: { text: 'a\na' },
      }),
    ).rejects.toMatchObject({ name: 'OpcError', code: 'FORBIDDEN' });

    await expect(
      recorder.callTool({
        callId: 'call-xorigin-denied',
        toolName: `mcp.${qaServerId}.browser_navigate`,
        arguments: { url: 'http://127.0.0.1:9999/secret' },
      }),
    ).rejects.toMatchObject({ name: 'OpcError', code: 'FORBIDDEN' });

    expect(delegateCalls).toHaveLength(0);

    const navRes = await recorder.callTool({
      callId: 'call-nav-ok',
      toolName: `mcp.${qaServerId}.browser_navigate`,
      arguments: { url: `${fixtureOrigin}/#/home` },
    });
    expect(navRes.isError).toBe(false);

    const snapRes = await recorder.callTool({
      callId: 'call-snap-remote-err',
      toolName: `mcp.${qaServerId}.browser_snapshot`,
      arguments: {},
    });
    expect(snapRes.isError).toBe(false);
    expect(delegateCalls).toHaveLength(2);

    const records = recorder.getRecords();
    expect(records).toHaveLength(5);
    expect(records.filter((r) => r.rejectedByPolicy)).toHaveLength(3);
    const snapRecord = records.find((r) => r.callId === 'call-snap-remote-err');
    expect(snapRecord?.outerIsError).toBe(false);
    expect(snapRecord?.remoteIsError).toBe(true);
  });

  it('fails fast in RecordingMcpGateway.listTools when any canonical tool is missing and rejects malformed args with zero delegation (F-007)', async () => {
    const qaServerId = 'qa_browser';
    const fixtureOrigin = 'http://127.0.0.1:41234';
    const delegateCalls: McpToolCallRequest[] = [];

    const incompleteTools = buildCanonicalFakeTools(qaServerId).filter(
      (t) => t.name !== `mcp.${qaServerId}.browser_type`,
    );
    const incompleteDelegate: McpGatewayPort = {
      listTools: async () => incompleteTools,
      callTool: async (req) => {
        delegateCalls.push(req);
        return {
          callId: req.callId,
          toolName: req.toolName,
          output: { text: 'ok', isError: false },
          isError: false,
          durationMs: 1,
          costMicroUsd: nonNegativeMicroUsd(0n),
        };
      },
    };
    const incompleteRecorder = new RecordingMcpGateway({
      delegate: incompleteDelegate,
      qaServerId,
      fixtureOrigin,
    });
    await expect(incompleteRecorder.listTools()).rejects.toMatchObject({
      name: 'OpcError',
      code: 'VALIDATION_ERROR',
      message: expect.stringContaining(`mcp.${qaServerId}.browser_type`),
    });

    const fullDelegate: McpGatewayPort = {
      listTools: async () => buildCanonicalFakeTools(qaServerId),
      callTool: async (req) => {
        delegateCalls.push(req);
        return {
          callId: req.callId,
          toolName: req.toolName,
          output: { text: 'ok', isError: false },
          isError: false,
          durationMs: 1,
          costMicroUsd: nonNegativeMicroUsd(0n),
        };
      },
    };
    const recorder = new RecordingMcpGateway({
      delegate: fullDelegate,
      qaServerId,
      fixtureOrigin,
    });
    await recorder.listTools();

    // Malformed args must throw typed VALIDATION_ERROR, record rejectedByPolicy=true, and NEVER delegate
    await expect(
      recorder.callTool({
        callId: 'bad-type-missing-text',
        toolName: `mcp.${qaServerId}.browser_type`,
        arguments: { target: 'e10' },
      }),
    ).rejects.toMatchObject({ name: 'OpcError', code: 'VALIDATION_ERROR' });

    await expect(
      recorder.callTool({
        callId: 'bad-type-blank-text',
        toolName: `mcp.${qaServerId}.browser_type`,
        arguments: { target: 'e10', text: '   ' },
      }),
    ).rejects.toMatchObject({ name: 'OpcError', code: 'VALIDATION_ERROR' });

    await expect(
      recorder.callTool({
        callId: 'bad-click-missing-target',
        toolName: `mcp.${qaServerId}.browser_click`,
        arguments: { element: 'Submit button' },
      }),
    ).rejects.toMatchObject({ name: 'OpcError', code: 'VALIDATION_ERROR' });

    await expect(
      recorder.callTool({
        callId: 'bad-resize-string-width',
        toolName: `mcp.${qaServerId}.browser_resize`,
        arguments: { width: '1440', height: 900 },
      }),
    ).rejects.toMatchObject({ name: 'OpcError', code: 'VALIDATION_ERROR' });

    await expect(
      recorder.callTool({
        callId: 'bad-wait-empty',
        toolName: `mcp.${qaServerId}.browser_wait_for`,
        arguments: {},
      }),
    ).rejects.toMatchObject({ name: 'OpcError', code: 'VALIDATION_ERROR' });

    expect(delegateCalls).toHaveLength(0);
    expect(recorder.getRecords()).toHaveLength(5);
    expect(recorder.getRecords().every((r) => r.rejectedByPolicy && r.outerIsError)).toBe(true);

    // Well-formed canonical arguments pass validation and delegate cleanly
    await recorder.callTool({
      callId: 'good-click',
      toolName: `mcp.${qaServerId}.browser_click`,
      arguments: { target: 'e10', element: 'Submit button' },
    });
    await recorder.callTool({
      callId: 'good-type',
      toolName: `mcp.${qaServerId}.browser_type`,
      arguments: { target: 'e11', text: '季度预算复盘' },
    });
    expect(delegateCalls).toHaveLength(2);
  });

  it('forwards same-origin assets/SSE through LoopbackAllowlistProxy and blocks 302 targets & CONNECT tunnels with 403 attribution', async () => {
    let deniedHits = 0;
    const deniedServer = createServer((_req, res) => {
      deniedHits += 1;
      res.writeHead(200);
      res.end('should-never-be-reached');
    });
    await new Promise<void>((r) => deniedServer.listen(0, '127.0.0.1', () => r()));
    const deniedPort = (deniedServer.address() as AddressInfo).port;

    const allowedServer = createServer((req, res) => {
      if (req.url === '/redirect-denied') {
        res.writeHead(302, { Location: `http://127.0.0.1:${deniedPort}/leaked` });
        res.end();
        return;
      }
      if (req.url === '/stream') {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.write('data: hello-sse\n\n');
        res.end();
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    });
    await new Promise<void>((r) => allowedServer.listen(0, '127.0.0.1', () => r()));
    const allowedPort = (allowedServer.address() as AddressInfo).port;

    const proxy = await startLoopbackAllowlistProxy({ allowedPort });
    try {
      const sendViaProxy = (
        targetUrl: string,
        method = 'GET',
      ): Promise<{ status: number; body: string; location: string | undefined }> =>
        new Promise((resolveReq, rejectReq) => {
          const req = httpRequest(
            {
              hostname: '127.0.0.1',
              port: proxy.port,
              method,
              path: targetUrl,
              headers: { Host: new URL(targetUrl).host },
            },
            (res) => {
              const chunks: Buffer[] = [];
              res.on('data', (c: Buffer) => chunks.push(c));
              res.on('end', () => {
                resolveReq({
                  status: res.statusCode ?? 0,
                  body: Buffer.concat(chunks).toString('utf8'),
                  location:
                    typeof res.headers.location === 'string' ? res.headers.location : undefined,
                });
              });
            },
          );
          req.on('error', rejectReq);
          req.end();
        });

      const okRes = await sendViaProxy(`http://127.0.0.1:${allowedPort}/ok`);
      expect(okRes.status).toBe(200);
      expect(JSON.parse(okRes.body)).toEqual({ ok: true });

      const sseRes = await sendViaProxy(`http://127.0.0.1:${allowedPort}/stream`);
      expect(sseRes.status).toBe(200);
      expect(sseRes.body).toContain('data: hello-sse');

      const redirRes = await sendViaProxy(`http://127.0.0.1:${allowedPort}/redirect-denied`);
      expect(redirRes.status).toBe(302);
      expect(redirRes.location).toBe(`http://127.0.0.1:${deniedPort}/leaked`);
      expect(deniedHits).toBe(0);

      const followDenied = await sendViaProxy(redirRes.location!);
      expect(followDenied.status).toBe(403);
      expect(deniedHits).toBe(0);

      const connectStatus = await new Promise<number>((resolveConnect, rejectConnect) => {
        const req = httpRequest({
          hostname: '127.0.0.1',
          port: proxy.port,
          method: 'CONNECT',
          path: `127.0.0.1:${deniedPort}`,
        });
        req.on('connect', (res, socket) => {
          socket.destroy();
          resolveConnect(res.statusCode ?? 0);
        });
        req.on('error', rejectConnect);
        req.end();
      });
      expect(connectStatus).toBe(403);
      expect(deniedHits).toBe(0);

      const stats = proxy.getStats();
      expect(stats.allowedCount).toBe(3);
      expect(
        stats.deniedEntries.some(
          (e) => e.status === 403 && e.targetHostPort === `127.0.0.1:${deniedPort}`,
        ),
      ).toBe(true);
      expect(stats.deniedEntries.some((e) => e.method === 'CONNECT' && e.status === 403)).toBe(true);
    } finally {
      await proxy.close();
      await new Promise<void>((r) => allowedServer.close(() => r()));
      await new Promise<void>((r) => deniedServer.close(() => r()));
    }
  });

  it('prepares bounded correlated image_url contentParts and enforces worst-case spend cap, exactly-once settlement dispatch, and unresolved billing lock', async () => {
    const pngBytes = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00]);
    const prepare = createLiveVisionPrepareModelRequest({
      getPendingScreenshots: () => [
        { callId: 'call-shot-1', mimeType: 'image/png', bytes: pngBytes },
      ],
    });

    const prepared = prepare({
      requestId: 'req-live-1',
      modelId: 'codex/gpt-6.2-sol',
      messages: [{ role: 'user', content: 'Review the dashboard UX' }],
      requestedTokens: 300,
      maxOutputTokens: 256,
    });
    expect(prepared.additionalInputTokens).toBe(MAX_IMAGE_INPUT_TOKENS_PER_IMAGE);
    expect(prepared.messages).toHaveLength(2);
    expect(prepared.messages[1]?.content).toContain('call-shot-1');
    expect(prepared.messages[1]?.contentParts?.[1]).toMatchObject({
      type: 'image_url',
      imageUrl: {
        url: `data:image/png;base64,${Buffer.from(pngBytes).toString('base64')}`,
        detail: 'high',
      },
    });

    const capturedHttpBodies: Record<string, unknown>[] = [];
    const pricingByModel = buildPricingMapFromCatalog(MAGPIE_CODEX_MODELS);
    const controlledHttpGateway = new HttpModelGateway({
      baseUrl: 'http://127.0.0.1:0/v1',
      apiKey: 'controlled-test-key',
      providerId: 'magpie',
      defaultModel: 'codex/gpt-6.2-sol',
      pricingByModel,
      models: MAGPIE_CODEX_MODELS,
      fetchFn: async (_input, init) => {
        capturedHttpBodies.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>);
        const encoder = new TextEncoder();
        const sse = [
          `data: ${JSON.stringify({ choices: [{ delta: { content: '{"ok":true}' } }] })}\n\n`,
          `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 1600, completion_tokens: 40 } })}\n\n`,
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

    const executedSettlements: Array<{ readonly idempotencyKey: string; readonly payload: unknown }> =
      [];
    const fakeBus = {
      execute: async (input: {
        readonly commandType: string;
        readonly idempotencyKey: string;
        readonly payload: unknown;
      }) => {
        executedSettlements.push({
          idempotencyKey: input.idempotencyKey,
          payload: input.payload,
        });
        return {
          replayed: false,
          auditId: randomUUID(),
          result: { usageEntryId: randomUUID() },
        };
      },
    } as unknown as CommandBus;

    const cid = companyId(randomUUID());
    const envId = envelopeId(randomUUID());
    const settler = principalId(randomUUID());
    const tid = taskId(randomUUID());
    const sid = stepId(randomUUID());

    // 1. Admitted request -> serializes image_url + invokes SettleUsage exactly once
    const meteredOk = new MeteredLiveQaModelGateway({
      delegate: controlledHttpGateway,
      bus: fakeBus,
      companyId: cid,
      envelopeId: envId,
      providerAccount: 'magpie:qa',
      settlerPrincipalId: settler,
      taskId: tid,
      stepId: sid,
      maxSpendMicroUsd: nonNegativeMicroUsd(500_000n),
      pricingByModel,
    });

    const events: ModelStreamEvent[] = [];
    for await (const ev of meteredOk.invokeStream({
      requestId: 'req-live-ok-1',
      model: 'codex/gpt-6.2-sol',
      messages: prepared.messages,
      maxOutputTokens: 256,
    })) {
      events.push(ev);
    }
    expect(events.some((e) => e.type === 'done')).toBe(true);
    expect(capturedHttpBodies).toHaveLength(1);
    const serializedMsgs = capturedHttpBodies[0]!['messages'] as Array<{ content: unknown }>;
    const visionParts = serializedMsgs[1]!.content as Array<{
      type: string;
      image_url?: { url: string };
    }>;
    expect(visionParts[1]?.type).toBe('image_url');
    expect(visionParts[1]?.image_url?.url).toBe(
      `data:image/png;base64,${Buffer.from(pngBytes).toString('base64')}`,
    );
    expect(executedSettlements).toHaveLength(1);
    expect(executedSettlements[0]?.idempotencyKey).toBe(`qa-gw-settle:${sid}:req-live-ok-1`);
    expect(meteredOk.reservedInFlightMicroUsd).toBe(0n);
    expect(meteredOk.billingUnresolved).toBe(false);

    // 2. Over-cap request -> fails closed BEFORE dispatching HTTP request
    const callsBeforeDenial = capturedHttpBodies.length;
    const meteredTinyCap = new MeteredLiveQaModelGateway({
      delegate: controlledHttpGateway,
      bus: fakeBus,
      companyId: cid,
      envelopeId: envId,
      providerAccount: 'magpie:qa',
      settlerPrincipalId: settler,
      taskId: tid,
      stepId: sid,
      maxSpendMicroUsd: nonNegativeMicroUsd(1n),
      pricingByModel,
    });
    await expect(async () => {
      for await (const _ev of meteredTinyCap.invokeStream({
        requestId: 'req-live-denied-1',
        model: 'codex/gpt-6.2-sol',
        messages: prepared.messages,
        maxOutputTokens: 256,
      })) {
        // should never yield
      }
    }).rejects.toMatchObject({ name: 'OpcError', code: 'BUDGET_EXCEEDED' });
    expect(capturedHttpBodies.length).toBe(callsBeforeDenial);

    // 3. Provider missing authoritative usage -> keeps worst-case hold locked & blocks next call
    let unbilledProviderCalls = 0;
    const noUsageDelegate: ModelGatewayPort = {
      describe: () => controlledHttpGateway.describe(),
      listModels: () => controlledHttpGateway.listModels(),
      async *invokeStream() {
        unbilledProviderCalls += 1;
        yield { type: 'chunk', delta: 'hi', index: 0 };
        yield {
          type: 'done',
          finishReason: 'stop',
          fullText: 'hi',
          usage: { inputTokens: 0, outputTokens: 0, costMicroUsd: nonNegativeMicroUsd(0n) },
          usageReported: false,
        };
      },
    };
    const meteredNoUsage = new MeteredLiveQaModelGateway({
      delegate: noUsageDelegate,
      bus: fakeBus,
      companyId: cid,
      envelopeId: envId,
      providerAccount: 'magpie:qa',
      settlerPrincipalId: settler,
      taskId: tid,
      stepId: sid,
      maxSpendMicroUsd: nonNegativeMicroUsd(500_000n),
      pricingByModel,
    });
    for await (const _ev of meteredNoUsage.invokeStream({
      requestId: 'req-unbilled-1',
      model: 'codex/gpt-6.2-sol',
      messages: prepared.messages,
      maxOutputTokens: 256,
    })) {
      // consume stream
    }
    expect(unbilledProviderCalls).toBe(1);
    expect(meteredNoUsage.billingUnresolved).toBe(true);
    expect(meteredNoUsage.reservedInFlightMicroUsd).toBeGreaterThan(0n);

    await expect(async () => {
      for await (const _ev of meteredNoUsage.invokeStream({
        requestId: 'req-unbilled-2',
        model: 'codex/gpt-6.2-sol',
        messages: prepared.messages,
        maxOutputTokens: 256,
      })) {
        // blocked before provider call
      }
    }).rejects.toMatchObject({ name: 'OpcError', code: 'BUDGET_EXCEEDED' });
    expect(unbilledProviderCalls).toBe(1);

    // 4. Real HttpModelGateway over loopback HTTP SSE server completing WITHOUT a usage object (F-003)
    let loopbackSseHits = 0;
    const noUsageSseServer = createServer((req, res) => {
      loopbackSseHits += 1;
      req.resume();
      req.on('end', () => {
        const sse = [
          `data: ${JSON.stringify({ choices: [{ delta: { content: '{"type":"complete","summary":"done","outputText":"{}"}' } }] })}\n\n`,
          `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] })}\n\n`,
          'data: [DONE]\n\n',
        ].join('');
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.end(sse);
      });
    });
    await new Promise<void>((r) => noUsageSseServer.listen(0, '127.0.0.1', () => r()));
    const noUsageSsePort = (noUsageSseServer.address() as AddressInfo).port;

    try {
      const realLoopbackHttpGateway = new HttpModelGateway({
        baseUrl: `http://127.0.0.1:${noUsageSsePort}/v1`,
        apiKey: 'loopback-no-usage-key',
        providerId: 'magpie',
        defaultModel: 'codex/gpt-6.2-sol',
        pricingByModel,
        models: MAGPIE_CODEX_MODELS,
      });

      const settlementsBeforeLoopback = executedSettlements.length;
      const meteredLoopbackNoUsage = new MeteredLiveQaModelGateway({
        delegate: realLoopbackHttpGateway,
        bus: fakeBus,
        companyId: cid,
        envelopeId: envId,
        providerAccount: 'magpie:qa',
        settlerPrincipalId: settler,
        taskId: tid,
        stepId: sid,
        maxSpendMicroUsd: nonNegativeMicroUsd(500_000n),
        pricingByModel,
      });

      const observedLoopbackEvents: ModelStreamEvent[] = [];
      for await (const ev of meteredLoopbackNoUsage.invokeStream({
        requestId: 'req-loopback-no-usage-1',
        model: 'codex/gpt-6.2-sol',
        messages: prepared.messages,
        maxOutputTokens: 256,
      })) {
        observedLoopbackEvents.push(ev);
      }

      // Confirm HttpModelGateway emitted synthetic usage + done with usageReported === false
      expect(
        observedLoopbackEvents.some((e) => e.type === 'usage' && e.usageReported === false),
      ).toBe(true);
      expect(
        observedLoopbackEvents.some((e) => e.type === 'done' && e.usageReported === false),
      ).toBe(true);
      // Confirm MeteredLiveQaModelGateway did NOT settle zero cost, kept hold locked, and blocked next call
      expect(loopbackSseHits).toBe(1);
      expect(executedSettlements.length).toBe(settlementsBeforeLoopback);
      expect(meteredLoopbackNoUsage.billingUnresolved).toBe(true);
      expect(meteredLoopbackNoUsage.reservedInFlightMicroUsd).toBeGreaterThan(0n);

      await expect(async () => {
        for await (const _ev of meteredLoopbackNoUsage.invokeStream({
          requestId: 'req-loopback-no-usage-2',
          model: 'codex/gpt-6.2-sol',
          messages: prepared.messages,
          maxOutputTokens: 256,
        })) {
          // must be blocked before contacting loopback server
        }
      }).rejects.toMatchObject({ name: 'OpcError', code: 'BUDGET_EXCEEDED' });
      expect(loopbackSseHits).toBe(1);
    } finally {
      await new Promise<void>((r) => noUsageSseServer.close(() => r()));
    }
  });

  it('fails closed before launching any fixture when explicit live mode has missing credentials, missing OPC_MODEL_BASE_URL, or unsupported model (F-004, F-014)', async () => {
    const prevLive = process.env['OPC_AI_QA_LIVE'];
    const prevOpcKey = process.env['OPC_MODEL_API_KEY'];
    const prevOpenAiKey = process.env['OPENAI_API_KEY'];
    const prevBaseUrl = process.env['OPC_MODEL_BASE_URL'];
    const prevModel = process.env['OPC_AI_QA_MODEL'];
    const uncreatedOutDir = join(tmpdir(), `opc-qa-f004-never-created-${randomUUID()}`);

    try {
      delete process.env['OPC_AI_QA_LIVE'];
      process.env['OPC_MODEL_API_KEY'] = '   ';
      process.env['OPENAI_API_KEY'] = '';
      process.env['OPC_MODEL_BASE_URL'] = 'http://127.0.0.1:3425/v1';

      let caughtExplicit: unknown;
      try {
        await runAiBrowserQaSession({ outputDir: uncreatedOutDir, liveVision: true });
      } catch (err) {
        caughtExplicit = err;
      }
      expect(caughtExplicit).toMatchObject({ name: 'OpcError', code: 'VALIDATION_ERROR' });
      const explicitMsg = caughtExplicit instanceof Error ? caughtExplicit.message : String(caughtExplicit);
      expect(explicitMsg).toContain('OPC_MODEL_API_KEY');
      expect(explicitMsg).toContain('OPENAI_API_KEY');
      expect(existsSync(uncreatedOutDir)).toBe(false);

      // Also verify OPC_AI_QA_LIVE=1 with unset keys fails fast without leaking values
      process.env['OPC_AI_QA_LIVE'] = '1';
      delete process.env['OPC_MODEL_API_KEY'];
      delete process.env['OPENAI_API_KEY'];

      let caughtEnvLive: unknown;
      try {
        await runAiBrowserQaSession({ outputDir: uncreatedOutDir });
      } catch (err) {
        caughtEnvLive = err;
      }
      expect(caughtEnvLive).toMatchObject({ name: 'OpcError', code: 'VALIDATION_ERROR' });
      const envMsg = caughtEnvLive instanceof Error ? caughtEnvLive.message : String(caughtEnvLive);
      expect(envMsg).toContain('OPC_MODEL_API_KEY');
      expect(envMsg).toContain('OPENAI_API_KEY');
      expect(existsSync(uncreatedOutDir)).toBe(false);

      // F-014: Configured Magpie key with OPC_MODEL_BASE_URL unset MUST fail closed BEFORE fixture
      // startup and NEVER default to https://api.openai.com/v1 or leak the key value.
      const secretSentinel = 'magpie-secret-do-not-leak-to-openai';
      process.env['OPC_MODEL_API_KEY'] = secretSentinel;
      delete process.env['OPC_MODEL_BASE_URL'];

      let caughtMissingUrl: unknown;
      try {
        await runAiBrowserQaSession({ outputDir: uncreatedOutDir, liveVision: true });
      } catch (err) {
        caughtMissingUrl = err;
      }
      expect(caughtMissingUrl).toMatchObject({ name: 'OpcError', code: 'VALIDATION_ERROR' });
      const missingUrlMsg =
        caughtMissingUrl instanceof Error ? caughtMissingUrl.message : String(caughtMissingUrl);
      expect(missingUrlMsg).toContain('OPC_MODEL_BASE_URL');
      expect(missingUrlMsg).toContain('http://127.0.0.1:3425/v1');
      expect(missingUrlMsg).not.toContain(secretSentinel);
      expect(existsSync(uncreatedOutDir)).toBe(false);

      // Blank OPC_MODEL_BASE_URL also fails closed
      process.env['OPC_MODEL_BASE_URL'] = '   ';
      await expect(
        runAiBrowserQaSession({ outputDir: uncreatedOutDir, liveVision: true }),
      ).rejects.toMatchObject({ name: 'OpcError', code: 'VALIDATION_ERROR' });
      expect(existsSync(uncreatedOutDir)).toBe(false);

      // Unsupported model fails closed before fixture startup
      process.env['OPC_MODEL_BASE_URL'] = 'http://127.0.0.1:3425/v1';
      await expect(
        runAiBrowserQaSession({
          outputDir: uncreatedOutDir,
          liveVision: true,
          liveModelId: 'gpt-4o-unsupported-outside-catalog',
        }),
      ).rejects.toMatchObject({ name: 'OpcError', code: 'VALIDATION_ERROR' });
      expect(existsSync(uncreatedOutDir)).toBe(false);
    } finally {
      if (prevLive === undefined) delete process.env['OPC_AI_QA_LIVE'];
      else process.env['OPC_AI_QA_LIVE'] = prevLive;
      if (prevOpcKey === undefined) delete process.env['OPC_MODEL_API_KEY'];
      else process.env['OPC_MODEL_API_KEY'] = prevOpcKey;
      if (prevOpenAiKey === undefined) delete process.env['OPENAI_API_KEY'];
      else process.env['OPENAI_API_KEY'] = prevOpenAiKey;
      if (prevBaseUrl === undefined) delete process.env['OPC_MODEL_BASE_URL'];
      else process.env['OPC_MODEL_BASE_URL'] = prevBaseUrl;
      if (prevModel === undefined) delete process.env['OPC_AI_QA_MODEL'];
      else process.env['OPC_AI_QA_MODEL'] = prevModel;
    }
  });

  it('parses and strictly validates live multimodal findings, PNG screenshot presence, callIds, and screenshot paths (F-005)', () => {
    const homeSnapText = [
      '### Page',
      '- Page URL: http://127.0.0.1:45678/#/home',
      '- Page Title: OPC OS',
      '### Snapshot',
      '```yaml',
      '- main [ref=e1]:',
      '  - region "欢迎概览" [ref=e2]',
      '  - form "向 AI 团队发起新工作" [ref=e3]',
      '```',
    ].join('\n');

    const recordedCalls: readonly RecordedMcpCallEntry[] = [
      {
        callId: 'call-snap-1',
        toolName: 'mcp.qa_browser.browser_snapshot',
        arguments: {},
        durationMs: 25,
        outerIsError: false,
        remoteIsError: false,
        rejectedByPolicy: false,
        thrownError: null,
        outputText: homeSnapText,
        capturedImageCount: 0,
      },
      {
        callId: 'call-shot-1',
        toolName: 'mcp.qa_browser.browser_take_screenshot',
        arguments: {},
        durationMs: 40,
        outerIsError: false,
        remoteIsError: false,
        rejectedByPolicy: false,
        thrownError: null,
        outputText: 'screenshot',
        capturedImageCount: 1,
        preScreenshotSnapshotText: homeSnapText,
        postScreenshotSnapshotText: homeSnapText,
      },
      {
        callId: 'call-rejected-1',
        toolName: 'mcp.qa_browser.browser_evaluate',
        arguments: {},
        durationMs: 1,
        outerIsError: true,
        remoteIsError: false,
        rejectedByPolicy: true,
        thrownError: 'Blocked',
        outputText: '',
        capturedImageCount: 0,
      },
    ];

    const savedPngPath = join(tmpdir(), 'qa-shot-01-call-shot-1.png');
    const savedScreenshots = [
      {
        callId: 'call-shot-1',
        path: savedPngPath,
        byteLength: 1024,
        mimeType: 'image/png' as const,
      },
    ];

    // 1. Valid live findings referencing real callIds + saved PNG path + all 7 Section VIII fields
    const validFindings = parseAndValidateLiveQaOutput({
      verifiedArtifactText: JSON.stringify({
        findings: [
          {
            id: 'LIVE-01',
            page: 'Workspace Home (#/home)',
            viewport: '1440x900',
            criterion: '导航入口可见性',
            severity: 'P2',
            summary: '侧边栏缺少 AI 总台一级直达入口。',
            userAction: '打开工作台首页并检查左侧一级导航栏',
            expectedBehavior: '清晰展示 AI 总台一级直达入口',
            actualBehavior: '一级导航中未突出显示 AI 总台入口',
            evidenceCallIds: ['call-snap-1', 'call-shot-1'],
            screenshotCallId: 'call-shot-1',
            screenshotPath: savedPngPath,
          },
        ],
      }),
      recordedCalls,
      savedScreenshots,
    });
    expect(validFindings).toHaveLength(1);
    expect(validFindings[0]).toMatchObject({
      id: 'LIVE-01',
      severity: 'P2',
      userAction: '打开工作台首页并检查左侧一级导航栏',
      expectedBehavior: '清晰展示 AI 总台一级直达入口',
      actualBehavior: '一级导航中未突出显示 AI 总台入口',
      evidenceCallIds: ['call-snap-1', 'call-shot-1'],
      screenshotCallId: 'call-shot-1',
      screenshotPath: toPortablePath(savedPngPath),
    });
    expect(validFindings[0]?.screenshotPath).not.toContain('\\');

    // 2. Valid zero-finding live completion with >=1 captured PNG
    expect(
      parseAndValidateLiveQaOutput({
        verifiedArtifactText: JSON.stringify({ findings: [] }),
        recordedCalls,
        savedScreenshots,
      }),
    ).toEqual([]);

    // 3. Rejects zero-screenshot live completion
    expect(() =>
      parseAndValidateLiveQaOutput({
        verifiedArtifactText: JSON.stringify({ findings: [] }),
        recordedCalls,
        savedScreenshots: [],
      }),
    ).toThrow(/at least 1 validated captured PNG screenshot/i);

    // 4. Rejects fabricated/unrecorded evidenceCallId
    expect(() =>
      parseAndValidateLiveQaOutput({
        verifiedArtifactText: JSON.stringify({
          findings: [
            {
              id: 'LIVE-FAKE-CALL',
              page: 'Home',
              viewport: '1440x900',
              criterion: 'Clarity',
              severity: 'P1',
              summary: 'Fabricated call reference.',
              userAction: 'Inspect home',
              expectedBehavior: 'Clear layout',
              actualBehavior: 'Unclear layout',
              evidenceCallIds: ['call-does-not-exist'],
            },
          ],
        }),
        recordedCalls,
        savedScreenshots,
      }),
    ).toThrow(/unrecorded or policy-rejected callId/i);

    // 5. Rejects policy-rejected callId cited as evidence
    expect(() =>
      parseAndValidateLiveQaOutput({
        verifiedArtifactText: JSON.stringify({
          findings: [
            {
              id: 'LIVE-REJECTED-CALL',
              page: 'Home',
              viewport: '1440x900',
              criterion: 'Clarity',
              severity: 'P1',
              summary: 'Cites policy-rejected call.',
              userAction: 'Inspect home',
              expectedBehavior: 'Clear layout',
              actualBehavior: 'Unclear layout',
              evidenceCallIds: ['call-rejected-1'],
            },
          ],
        }),
        recordedCalls,
        savedScreenshots,
      }),
    ).toThrow(/unrecorded or policy-rejected callId/i);

    // 6. Rejects fabricated screenshotPath not saved for screenshotCallId
    expect(() =>
      parseAndValidateLiveQaOutput({
        verifiedArtifactText: JSON.stringify({
          findings: [
            {
              id: 'LIVE-FAKE-SHOT',
              page: 'Home',
              viewport: '1440x900',
              criterion: 'Clarity',
              severity: 'P2',
              summary: 'Cites unsaved screenshot.',
              userAction: 'Inspect home',
              expectedBehavior: 'Clear layout',
              actualBehavior: 'Unclear layout',
              evidenceCallIds: ['call-snap-1'],
              screenshotCallId: 'call-shot-1',
              screenshotPath: join(tmpdir(), 'non-existent-shot.png'),
            },
          ],
        }),
        recordedCalls,
        savedScreenshots,
      }),
    ).toThrow(/unsaved or mismatched screenshotPath/i);

    // 7. Rejects live finding omitting both screenshotCallId and screenshotPath even when run captured >= 1 PNG (F-005)
    expect(() =>
      parseAndValidateLiveQaOutput({
        verifiedArtifactText: JSON.stringify({
          findings: [
            {
              id: 'LIVE-NO-SHOT-EVIDENCE',
              page: 'Home',
              viewport: '1440x900',
              criterion: 'Clarity',
              severity: 'P1',
              summary: 'Finding cites valid snapshot callId but omits screenshot evidence.',
              userAction: 'Inspect home',
              expectedBehavior: 'Clear layout',
              actualBehavior: 'Unclear layout',
              evidenceCallIds: ['call-snap-1'],
            },
          ],
        }),
        recordedCalls,
        savedScreenshots,
      }),
    ).toThrow(/missing required screenshot evidence/i);

    let omittedShotErr: unknown;
    try {
      parseAndValidateLiveQaOutput({
        verifiedArtifactText: JSON.stringify({
          findings: [
            {
              id: 'LIVE-NULL-SHOT-EVIDENCE',
              page: 'Home',
              viewport: '1440x900',
              criterion: 'Clarity',
              severity: 'P1',
              summary: 'Explicit null screenshot fields must be rejected.',
              userAction: 'Inspect home',
              expectedBehavior: 'Clear layout',
              actualBehavior: 'Unclear layout',
              evidenceCallIds: ['call-snap-1'],
              screenshotCallId: null,
              screenshotPath: null,
            },
          ],
        }),
        recordedCalls,
        savedScreenshots,
      });
    } catch (err) {
      omittedShotErr = err;
    }
    expect(omittedShotErr).toMatchObject({ name: 'OpcError', code: 'VALIDATION_ERROR' });

    // 8. Rejects screenshotCallId pointing to a non-screenshot MCP call
    let nonShotCallErr: unknown;
    try {
      parseAndValidateLiveQaOutput({
        verifiedArtifactText: JSON.stringify({
          findings: [
            {
              id: 'LIVE-NON-SHOT-CALLID',
              page: 'Home',
              viewport: '1440x900',
              criterion: 'Clarity',
              severity: 'P2',
              summary: 'Cites snapshot callId as screenshotCallId.',
              userAction: 'Inspect home',
              expectedBehavior: 'Clear layout',
              actualBehavior: 'Unclear layout',
              evidenceCallIds: ['call-snap-1'],
              screenshotCallId: 'call-snap-1',
            },
          ],
        }),
        recordedCalls,
        savedScreenshots,
      });
    } catch (err) {
      nonShotCallErr = err;
    }
    expect(nonShotCallErr).toMatchObject({ name: 'OpcError', code: 'VALIDATION_ERROR' });

    // 9. Accepts live finding with required screenshotCallId alone and resolves saved PNG path
    const resolvedByCallId = parseAndValidateLiveQaOutput({
      verifiedArtifactText: JSON.stringify({
        findings: [
          {
            id: 'LIVE-SHOT-BY-CALLID',
            page: 'Home',
            viewport: '1440x900',
            criterion: 'Clarity',
            severity: 'P2',
            summary: 'Valid live finding referencing captured screenshot callId.',
            userAction: 'Inspect home dashboard',
            expectedBehavior: 'Clear navigation hierarchy',
            actualBehavior: 'Secondary CTA lacks contrast',
            evidenceCallIds: ['call-snap-1', 'call-shot-1'],
            screenshotCallId: 'call-shot-1',
          },
        ],
      }),
      recordedCalls,
      savedScreenshots,
    });
    expect(resolvedByCallId).toHaveLength(1);
    expect(resolvedByCallId[0]).toMatchObject({
      id: 'LIVE-SHOT-BY-CALLID',
      screenshotCallId: 'call-shot-1',
      screenshotPath: toPortablePath(savedPngPath),
    });
    expect(resolvedByCallId[0]?.screenshotPath).not.toContain('\\');

    // 10. Rejects non-JSON / invalid schema live artifact
    expect(() =>
      parseAndValidateLiveQaOutput({
        verifiedArtifactText: 'Plain text summary without structured findings JSON',
        recordedCalls,
        savedScreenshots,
      }),
    ).toThrow(/not valid JSON/i);
  });

  it('rejects path-only, wrong-tool PNG, errored screenshot, and cross-call mismatched screenshotPath live findings (F-003)', () => {
    const savedPngShot1 = join(tmpdir(), 'qa-f003-shot-1.png');
    const savedPngShot2 = join(tmpdir(), 'qa-f003-shot-2.png');
    const savedPngWrongTool = join(tmpdir(), 'qa-f003-snap-png.png');
    const savedPngRemoteErr = join(tmpdir(), 'qa-f003-remote-err.png');
    const savedPngOuterErr = join(tmpdir(), 'qa-f003-outer-err.png');

    const homeSnapText = [
      '- Page URL: http://127.0.0.1:45678/#/home',
      '- main [ref=e1]:',
      '  - region "欢迎概览" [ref=e2]',
    ].join('\n');

    const recordedCalls: readonly RecordedMcpCallEntry[] = [
      {
        callId: 'call-snap-1',
        toolName: 'mcp.qa_browser.browser_snapshot',
        arguments: {},
        durationMs: 20,
        outerIsError: false,
        remoteIsError: false,
        rejectedByPolicy: false,
        thrownError: null,
        outputText: homeSnapText,
        capturedImageCount: 1,
      },
      {
        callId: 'call-shot-1',
        toolName: 'mcp.qa_browser.browser_take_screenshot',
        arguments: {},
        durationMs: 35,
        outerIsError: false,
        remoteIsError: false,
        rejectedByPolicy: false,
        thrownError: null,
        outputText: 'shot-1',
        capturedImageCount: 1,
        preScreenshotSnapshotText: homeSnapText,
        postScreenshotSnapshotText: homeSnapText,
      },
      {
        callId: 'call-shot-2',
        toolName: 'mcp.qa_browser.browser_take_screenshot',
        arguments: {},
        durationMs: 38,
        outerIsError: false,
        remoteIsError: false,
        rejectedByPolicy: false,
        thrownError: null,
        outputText: 'shot-2',
        capturedImageCount: 1,
        preScreenshotSnapshotText: homeSnapText,
        postScreenshotSnapshotText: homeSnapText,
      },
      {
        callId: 'call-shot-remote-err',
        toolName: 'mcp.qa_browser.browser_take_screenshot',
        arguments: {},
        durationMs: 12,
        outerIsError: false,
        remoteIsError: true,
        rejectedByPolicy: false,
        thrownError: null,
        outputText: 'Error: page crashed',
        capturedImageCount: 1,
      },
      {
        callId: 'call-shot-outer-err',
        toolName: 'mcp.qa_browser.browser_take_screenshot',
        arguments: {},
        durationMs: 12,
        outerIsError: true,
        remoteIsError: false,
        rejectedByPolicy: false,
        thrownError: 'transport failed',
        outputText: '',
        capturedImageCount: 1,
      },
    ];

    const savedScreenshots = [
      { callId: 'call-shot-1', path: savedPngShot1, byteLength: 1024, mimeType: 'image/png' as const },
      { callId: 'call-shot-2', path: savedPngShot2, byteLength: 1024, mimeType: 'image/png' as const },
      { callId: 'call-snap-1', path: savedPngWrongTool, byteLength: 1024, mimeType: 'image/png' as const },
      { callId: 'call-shot-remote-err', path: savedPngRemoteErr, byteLength: 1024, mimeType: 'image/png' as const },
      { callId: 'call-shot-outer-err', path: savedPngOuterErr, byteLength: 1024, mimeType: 'image/png' as const },
    ];

    const expectValidationError = (fn: () => unknown): void => {
      let caught: unknown;
      try {
        fn();
      } catch (err) {
        caught = err;
      }
      expect(caught).toMatchObject({ name: 'OpcError', code: 'VALIDATION_ERROR' });
    };

    // Case 1: Path-only finding (valid saved PNG path, screenshotCallId omitted) -> REJECTED
    expectValidationError(() =>
      parseAndValidateLiveQaOutput({
        verifiedArtifactText: JSON.stringify({
          findings: [
            {
              id: 'F003-PATH-ONLY',
              page: 'Home (#/home)',
              viewport: '1440x900',
              criterion: 'Navigation',
              severity: 'P2',
              summary: 'Path-only finding omits screenshotCallId.',
              userAction: 'View home page',
              expectedBehavior: 'Visible nav',
              actualBehavior: 'Path only',
              evidenceCallIds: ['call-snap-1'],
              screenshotPath: savedPngShot1,
            },
          ],
        }),
        recordedCalls,
        savedScreenshots,
      }),
    );

    // Case 2: Wrong-tool PNG (browser_snapshot call with real saved PNG entry) -> REJECTED
    expectValidationError(() =>
      parseAndValidateLiveQaOutput({
        verifiedArtifactText: JSON.stringify({
          findings: [
            {
              id: 'F003-WRONG-TOOL',
              page: 'Home (#/home)',
              viewport: '1440x900',
              criterion: 'Navigation',
              severity: 'P2',
              summary: 'Cites browser_snapshot callId even though a PNG exists under it.',
              userAction: 'View home page',
              expectedBehavior: 'Valid screenshot',
              actualBehavior: 'Snapshot call cited',
              evidenceCallIds: ['call-snap-1'],
              screenshotCallId: 'call-snap-1',
              screenshotPath: savedPngWrongTool,
            },
          ],
        }),
        recordedCalls,
        savedScreenshots,
      }),
    );
    // Run-level rejection when ONLY wrong-tool PNG exists
    expectValidationError(() =>
      parseAndValidateLiveQaOutput({
        verifiedArtifactText: JSON.stringify({ findings: [] }),
        recordedCalls: recordedCalls.filter((c) => c.callId === 'call-snap-1'),
        savedScreenshots: [
          { callId: 'call-snap-1', path: savedPngWrongTool, byteLength: 1024, mimeType: 'image/png' as const },
        ],
      }),
    );

    // Case 3: Errored screenshot call (remoteIsError=true OR outerIsError=true with saved PNG) -> REJECTED
    for (const [errCallId, errPngPath] of [
      ['call-shot-remote-err', savedPngRemoteErr],
      ['call-shot-outer-err', savedPngOuterErr],
    ] as const) {
      expectValidationError(() =>
        parseAndValidateLiveQaOutput({
          verifiedArtifactText: JSON.stringify({
            findings: [
              {
                id: `F003-ERR-${errCallId}`,
                page: 'Home (#/home)',
                viewport: '1440x900',
                criterion: 'Status',
                severity: 'P1',
                summary: 'Cites an errored screenshot tool call.',
                userAction: 'View home page',
                expectedBehavior: 'Valid screenshot',
                actualBehavior: 'Errored screenshot cited',
                evidenceCallIds: ['call-snap-1'],
                screenshotCallId: errCallId,
                screenshotPath: errPngPath,
              },
            ],
          }),
          recordedCalls,
          savedScreenshots,
        }),
      );
      // Run-level rejection when ONLY errored screenshot call produced a PNG
      expectValidationError(() =>
        parseAndValidateLiveQaOutput({
          verifiedArtifactText: JSON.stringify({ findings: [] }),
          recordedCalls: recordedCalls.filter((c) => c.callId === errCallId),
          savedScreenshots: [
            { callId: errCallId, path: errPngPath, byteLength: 1024, mimeType: 'image/png' as const },
          ],
        }),
      );
    }

    // Case 4: Cross-call mismatched screenshotPath (screenshotCallId=call-shot-1, screenshotPath=savedPngShot2) -> REJECTED
    expectValidationError(() =>
      parseAndValidateLiveQaOutput({
        verifiedArtifactText: JSON.stringify({
          findings: [
            {
              id: 'F003-CROSS-CALL-PATH',
              page: 'Home (#/home)',
              viewport: '1440x900',
              criterion: 'Navigation',
              severity: 'P2',
              summary: 'Path belongs to call-shot-2 while screenshotCallId is call-shot-1.',
              userAction: 'View home page',
              expectedBehavior: 'Matching path',
              actualBehavior: 'Mismatched path',
              evidenceCallIds: ['call-snap-1', 'call-shot-1'],
              screenshotCallId: 'call-shot-1',
              screenshotPath: savedPngShot2,
            },
          ],
        }),
        recordedCalls,
        savedScreenshots,
      }),
    );
  });

  it('enforces conservative 1-token-per-UTF-8-byte & PNG-IHDR pre-dispatch admission and fail-closed authoritative overage enforcement (F-012)', async () => {
    const pricingByModel = buildPricingMapFromCatalog(MAGPIE_CODEX_MODELS);
    const executedSettlements: Array<{
      readonly idempotencyKey: string;
      readonly payload: Record<string, unknown>;
    }> = [];
    const fakeBus = {
      execute: async (input: {
        readonly commandType: string;
        readonly idempotencyKey: string;
        readonly payload: Record<string, unknown>;
      }) => {
        executedSettlements.push({
          idempotencyKey: input.idempotencyKey,
          payload: input.payload,
        });
        return {
          replayed: false,
          auditId: randomUUID(),
          result: { usageEntryId: randomUUID() },
        };
      },
    } as unknown as CommandBus;

    const cid = companyId(randomUUID());
    const envId = envelopeId(randomUUID());
    const settler = principalId(randomUUID());
    const tid = taskId(randomUUID());
    const sid = stepId(randomUUID());

    // Helper to build a minimal valid PNG header with arbitrary width/height in IHDR (bytes 16..23)
    const buildPngWithDimensions = (width: number, height: number): Buffer => {
      const buf = Buffer.alloc(33);
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(buf, 0);
      buf.writeUInt32BE(13, 8);
      buf.write('IHDR', 12, 'ascii');
      buf.writeUInt32BE(width, 16);
      buf.writeUInt32BE(height, 20);
      return buf;
    };

    // Verify PNG IHDR tile upper bound: 1440x900 = 3x2 tiles -> 3*2*512 + 256 = 3,328 tokens (well under $0.50 cap)
    const viewportPng = buildPngWithDimensions(1440, 900);
    expect(estimateImageInputTokensFromBytes(viewportPng)).toBe(3_328);

    // (a0) Documented Magpie provider-injected input token baseline (~5,427 tokens on a 31-byte
    // probe -> ~10,904 micro-USD at Sol rates): caps of 1,000, 10,000, and 10,900 micro-USD MUST
    // reject BEFORE dispatch with 0 provider hits, and unknown providers MUST fail closed.
    expect(PROVIDER_INJECTED_INPUT_TOKEN_BOUNDS['magpie']).toBeGreaterThanOrEqual(6_000);
    expect(() => resolveProviderInjectedInputTokenBound('unconfigured-provider')).toThrow(
      /provider-injected input token overhead bound/i,
    );

    let magpieBaselineHits = 0;
    const magpieBaselineHttp = new HttpModelGateway({
      baseUrl: 'http://127.0.0.1:0/v1',
      apiKey: 'magpie-baseline-key',
      providerId: 'magpie',
      defaultModel: 'codex/gpt-6.2-sol',
      pricingByModel,
      models: MAGPIE_CODEX_MODELS,
      fetchFn: async () => {
        magpieBaselineHits += 1;
        throw new Error('Magpie baseline probe under cap must never contact provider');
      },
    });
    const probeMessage31Bytes = 'Reply with exactly: OK (probe!)';
    expect(Buffer.byteLength(probeMessage31Bytes, 'utf8')).toBe(31);

    for (const tightCap of [1_000n, 10_000n, 10_900n]) {
      const meteredMagpieTight = new MeteredLiveQaModelGateway({
        delegate: magpieBaselineHttp,
        bus: fakeBus,
        companyId: cid,
        envelopeId: envId,
        providerAccount: 'magpie:qa',
        settlerPrincipalId: settler,
        taskId: tid,
        stepId: sid,
        maxSpendMicroUsd: nonNegativeMicroUsd(tightCap),
        pricingByModel,
      });
      await expect(async () => {
        for await (const _ev of meteredMagpieTight.invokeStream({
          requestId: `req-magpie-baseline-${tightCap.toString()}`,
          model: 'codex/gpt-6.2-sol',
          messages: [{ role: 'user', content: probeMessage31Bytes }],
          maxOutputTokens: 16,
        })) {
          // must reject pre-dispatch
        }
      }).rejects.toMatchObject({ name: 'OpcError', code: 'BUDGET_EXCEEDED' });
    }
    expect(magpieBaselineHits).toBe(0);

    // Unknown provider with no documented overhead bound fails closed with VALIDATION_ERROR & 0 hits
    let unknownProviderHits = 0;
    const unknownProviderDelegate: ModelGatewayPort = {
      describe: () => ({
        ...magpieBaselineHttp.describe(),
        providerId: 'unknown-custom-provider',
      }),
      listModels: () => magpieBaselineHttp.listModels(),
      async *invokeStream() {
        unknownProviderHits += 1;
        throw new Error('Unknown provider without overhead bound must fail closed before dispatch');
      },
    };
    const meteredUnknownProvider = new MeteredLiveQaModelGateway({
      delegate: unknownProviderDelegate,
      bus: fakeBus,
      companyId: cid,
      envelopeId: envId,
      providerAccount: 'unknown:qa',
      settlerPrincipalId: settler,
      taskId: tid,
      stepId: sid,
      maxSpendMicroUsd: nonNegativeMicroUsd(500_000n),
      pricingByModel,
    });
    await expect(async () => {
      for await (const _ev of meteredUnknownProvider.invokeStream({
        requestId: 'req-unknown-provider',
        model: 'codex/gpt-6.2-sol',
        messages: [{ role: 'user', content: 'hello' }],
        maxOutputTokens: 16,
      })) {
        // must fail closed
      }
    }).rejects.toMatchObject({ name: 'OpcError', code: 'VALIDATION_ERROR' });
    expect(unknownProviderHits).toBe(0);

    // (a) 300-byte prompt + 100 maxOutputTokens under 1,220 micro-USD cap MUST be rejected BEFORE
    // dispatch even with zero provider-injected overhead (pure 1-token-per-UTF-8-byte client bound)
    let nearCapProviderHits = 0;
    const nearCapHttp = new HttpModelGateway({
      baseUrl: 'http://127.0.0.1:0/v1',
      apiKey: 'near-cap-test-key',
      providerId: 'magpie',
      defaultModel: 'codex/gpt-6.2-sol',
      pricingByModel,
      models: MAGPIE_CODEX_MODELS,
      fetchFn: async () => {
        nearCapProviderHits += 1;
        throw new Error('Provider must never be called when conservative worst-case cost exceeds cap');
      },
    });

    const threeHundredBytePrompt = 'x'.repeat(300);
    const threeHundredByteCjkPrompt = '测'.repeat(100);
    expect(Buffer.byteLength(threeHundredBytePrompt, 'utf8')).toBe(300);
    expect(Buffer.byteLength(threeHundredByteCjkPrompt, 'utf8')).toBe(300);
    expect(
      estimatePreparedInputTokens([{ role: 'user', content: threeHundredBytePrompt }]),
    ).toBeGreaterThanOrEqual(300);

    const meteredNearCap = new MeteredLiveQaModelGateway({
      delegate: nearCapHttp,
      bus: fakeBus,
      companyId: cid,
      envelopeId: envId,
      providerAccount: 'magpie:qa',
      settlerPrincipalId: settler,
      taskId: tid,
      stepId: sid,
      maxSpendMicroUsd: nonNegativeMicroUsd(1_220n),
      pricingByModel,
      providerOverheadInputTokens: 0,
    });

    for (const [idx, prompt] of [threeHundredBytePrompt, threeHundredByteCjkPrompt].entries()) {
      await expect(async () => {
        for await (const _ev of meteredNearCap.invokeStream({
          requestId: `req-near-cap-${idx}`,
          model: 'codex/gpt-6.2-sol',
          messages: [{ role: 'user', content: prompt }],
          maxOutputTokens: 100,
        })) {
          // must never yield
        }
      }).rejects.toMatchObject({ name: 'OpcError', code: 'BUDGET_EXCEEDED' });
    }
    expect(nearCapProviderHits).toBe(0);
    expect(meteredNearCap.settledSpendMicroUsd).toBe(0n);
    expect(meteredNearCap.reservedInFlightMicroUsd).toBe(0n);
    expect(meteredNearCap.getUnsettledHoldCount()).toBe(0);

    // Oversized image (16384x16384 PNG) MUST also be rejected BEFORE dispatch under default $0.50 cap
    const giantPng = buildPngWithDimensions(16_384, 16_384);
    const meteredDefaultCap = new MeteredLiveQaModelGateway({
      delegate: nearCapHttp,
      bus: fakeBus,
      companyId: cid,
      envelopeId: envId,
      providerAccount: 'magpie:qa',
      settlerPrincipalId: settler,
      taskId: tid,
      stepId: sid,
      maxSpendMicroUsd: nonNegativeMicroUsd(500_000n),
      pricingByModel,
    });
    await expect(async () => {
      for await (const _ev of meteredDefaultCap.invokeStream({
        requestId: 'req-giant-image',
        model: 'codex/gpt-6.2-sol',
        messages: [
          {
            role: 'user',
            content: 'Inspect giant image',
            contentParts: [
              {
                type: 'image_url',
                imageUrl: {
                  url: `data:image/png;base64,${giantPng.toString('base64')}`,
                  detail: 'high',
                },
              },
            ],
          },
        ],
        maxOutputTokens: 256,
      })) {
        // must never yield
      }
    }).rejects.toMatchObject({ name: 'OpcError', code: 'BUDGET_EXCEEDED' });
    expect(nearCapProviderHits).toBe(0);

    // (b) Misbehaving/inflated provider reporting authoritative usage > maxSpendMicroUsd after admission:
    // MUST settle authoritative charge into ledger, throw BUDGET_EXCEEDED, release hold cleanly,
    // and permanently block any subsequent dispatch with 0 extra HTTP requests.
    let inflatedServerHits = 0;
    const inflatedSseServer = createServer((req, res) => {
      inflatedServerHits += 1;
      req.resume();
      req.on('end', () => {
        const sse = [
          `data: ${JSON.stringify({ choices: [{ delta: { content: '{"type":"complete","summary":"ok","outputText":"{}"}' } }] })}\n\n`,
          // codex/gpt-6.2-sol: 10,000 input * $2/1M (= 20,000) + 1,000 output * $10/1M (= 10,000) = 30,000 micro-USD > 20,000 cap
          `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 10_000, completion_tokens: 1_000 } })}\n\n`,
          'data: [DONE]\n\n',
        ].join('');
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.end(sse);
      });
    });
    await new Promise<void>((r) => inflatedSseServer.listen(0, '127.0.0.1', () => r()));
    const inflatedPort = (inflatedSseServer.address() as AddressInfo).port;

    try {
      const inflatedHttpGateway = new HttpModelGateway({
        baseUrl: `http://127.0.0.1:${inflatedPort}/v1`,
        apiKey: 'inflated-overage-key',
        providerId: 'magpie',
        defaultModel: 'codex/gpt-6.2-sol',
        pricingByModel,
        models: MAGPIE_CODEX_MODELS,
      });

      const meteredOverage = new MeteredLiveQaModelGateway({
        delegate: inflatedHttpGateway,
        bus: fakeBus,
        companyId: cid,
        envelopeId: envId,
        providerAccount: 'magpie:qa',
        settlerPrincipalId: settler,
        taskId: tid,
        stepId: sid,
        maxSpendMicroUsd: nonNegativeMicroUsd(20_000n),
        pricingByModel,
      });

      const settlementsBefore = executedSettlements.length;
      await expect(async () => {
        for await (const _ev of meteredOverage.invokeStream({
          requestId: 'req-inflated-overage-1',
          model: 'codex/gpt-6.2-sol',
          messages: [{ role: 'user', content: 'Short prompt admitted under 20000 micro-USD cap' }],
          maxOutputTokens: 100,
        })) {
          // stream must fail closed with BUDGET_EXCEEDED once authoritative usage exceeds cap
        }
      }).rejects.toMatchObject({ name: 'OpcError', code: 'BUDGET_EXCEEDED' });

      expect(inflatedServerHits).toBe(1);
      // Authoritative usage MUST still have been settled into ledger (never dropped)
      expect(executedSettlements.length).toBe(settlementsBefore + 1);
      expect(executedSettlements.at(-1)?.idempotencyKey).toBe(
        `qa-gw-settle:${sid}:req-inflated-overage-1`,
      );
      expect(executedSettlements.at(-1)?.payload['amountMicroUsd']).toBe('30000');
      expect(meteredOverage.settledSpendMicroUsd).toBe(30_000n);
      expect(meteredOverage.reservedInFlightMicroUsd).toBe(0n);
      expect(meteredOverage.getUnsettledHoldCount()).toBe(0);
      expect(meteredOverage.billingUnresolved).toBe(false);
      expect(meteredOverage.spendCapExceeded).toBe(true);
      expect(meteredOverage.getSpendCapExceededReason()).toContain('30000');
      expect(meteredOverage.getSpendCapExceededReason()).toContain('20000');

      // Any subsequent dispatch MUST be blocked before contacting provider (0 extra hits)
      await expect(async () => {
        for await (const _ev of meteredOverage.invokeStream({
          requestId: 'req-inflated-overage-2',
          model: 'codex/gpt-6.2-sol',
          messages: [{ role: 'user', content: 'tiny' }],
          maxOutputTokens: 10,
        })) {
          // blocked by sticky spendCapExceeded flag
        }
      }).rejects.toMatchObject({ name: 'OpcError', code: 'BUDGET_EXCEEDED' });
      expect(inflatedServerHits).toBe(1);
    } finally {
      await new Promise<void>((r) => inflatedSseServer.close(() => r()));
    }
  });

  it('serializes discovered MCP tool descriptors compactly and deterministically with descriptions and required inputSchema fields (F-013)', () => {
    const canonicalTools = buildCanonicalFakeTools('qa_browser');
    const serializedForward = formatDiscoveredToolDescriptorsForPrompt(canonicalTools);
    const serializedReversed = formatDiscoveredToolDescriptorsForPrompt([...canonicalTools].reverse());

    // Deterministic output independent of input ordering
    expect(serializedForward).toBe(serializedReversed);
    // Compact enough not to bloat prompt tokens
    expect(Buffer.byteLength(serializedForward, 'utf8')).toBeLessThan(6_000);

    const parsed = JSON.parse(serializedForward) as Array<{
      readonly name: string;
      readonly description: string;
      readonly inputSchema: {
        readonly type?: string;
        readonly required?: readonly string[];
        readonly properties?: Readonly<Record<string, { readonly type?: string }>>;
      };
    }>;

    expect(parsed).toHaveLength(CANONICAL_BROWSER_QA_TOOLS.length);

    const clickTool = parsed.find((t) => t.name === 'mcp.qa_browser.browser_click');
    expect(clickTool).toBeDefined();
    expect(clickTool?.description).toContain('browser_click');
    expect(clickTool?.inputSchema.required).toEqual(['target']);
    expect(clickTool?.inputSchema.properties?.['target']?.type).toBe('string');

    const navTool = parsed.find((t) => t.name === 'mcp.qa_browser.browser_navigate');
    expect(navTool).toBeDefined();
    expect(navTool?.inputSchema.required).toEqual(['url']);
    expect(navTool?.inputSchema.properties?.['url']?.type).toBe('string');
  });

  it('propagates pre-callback withIsolatedTestDb rejections promptly from startIsolatedOpcBrowserApp without hanging (F-001)', async () => {
    const startedAt = Date.now();
    let caught: unknown;
    try {
      await startIsolatedOpcBrowserApp({
        withIsolatedTestDbImpl: async () => {
          throw new Error('CREATE DATABASE permission denied (pre-callback)');
        },
      });
    } catch (err) {
      caught = err;
    }
    const elapsedMs = Date.now() - startedAt;
    expect(caught).toBeInstanceOf(Error);
    expect((caught as Error).message).toBe('CREATE DATABASE permission denied (pre-callback)');
    expect(elapsedMs).toBeLessThan(1_000);
  }, 5_000);

  it('parses Playwright MCP Page URL headers and bounding-box accessibility snapshots and evaluates all deterministic UX rules (F-002)', () => {
    const shotPathWindowsStyle = 'D:\\Project\\OPC\\test-results\\ai-qa-screenshots\\qa-shot-01-snap.png';
    const expectedPortablePath = toPortablePath(shotPathWindowsStyle);

    // Verify dynamic Page URL + [box=...] + [disabled] parsing
    const sampleHeaderSnapshot = [
      '### Page',
      '- Page URL: http://127.0.0.1:45678/#/tasks?filter=running',
      '- Page Title: OPC OS Console',
      '### Snapshot',
      '```yaml',
      '- link "我的任务" [ref=e12] [cursor=pointer] [box=16,184,208,38]',
      '- textbox "描述你想交给 AI 团队完成的工作" [ref=e42] [box=320,210,780,108]',
      '- button "交给 AI 团队规划" [disabled] [ref=e48] [box=980,340,140,38]',
      '```',
    ].join('\n');

    expect(parseSnapshotPageInfo(sampleHeaderSnapshot)).toEqual({
      url: 'http://127.0.0.1:45678/#/tasks?filter=running',
      hashRoute: '#/tasks',
      title: 'OPC OS Console',
    });
    const parsedEls = parseAccessibilitySnapshotElements(sampleHeaderSnapshot);
    expect(parsedEls).toEqual([
      {
        role: 'link',
        name: '我的任务',
        ref: 'e12',
        box: { x: 16, y: 184, width: 208, height: 38 },
      },
      {
        role: 'textbox',
        name: '描述你想交给 AI 团队完成的工作',
        ref: 'e42',
        box: { x: 320, y: 210, width: 780, height: 108 },
      },
      {
        role: 'button',
        name: '交给 AI 团队规划',
        ref: 'e48',
        disabled: true,
        box: { x: 980, y: 340, width: 140, height: 38 },
      },
    ]);

    const cleanHomeSnapshot = [
      '- Page URL: http://127.0.0.1:45678/#/home',
      '- link "工作台" [ref=e1] [box=16,80,200,36]',
      '- link "AI 总台" [ref=e2] [box=16,120,200,36]',
      '- link "我的任务" [ref=e3] [box=16,160,200,36]',
      '- link "待我审批" [ref=e4] [box=16,200,200,36]',
      '- link "系统设置" [ref=e5] [box=16,240,200,36]',
      '- status "AI 团队运行正常" [ref=e6] [box=320,20,160,28]',
      '- textbox "描述你想交给 AI 团队完成的工作" [ref=e7] [box=320,160,760,110]',
      '- button "交给 AI 团队规划" [ref=e8] [box=920,290,160,38]',
    ].join('\n');

    // Rule 0 — Navigation clarity (passing vs failing)
    expect(
      evaluateDeterministicSnapshotUxRules({
        area: 'home',
        pageLabel: 'Workspace Home (#/home)',
        viewport: '1440x900',
        snapshotText: cleanHomeSnapshot,
        snapshotCallId: 'snap-home-ok',
        screenshotCallId: 'shot-home-ok',
        screenshotPath: shotPathWindowsStyle,
      }),
    ).toEqual([]);

    const missingNavSnapshot = [
      '- Page URL: http://127.0.0.1:45678/#/home',
      '- link "工作台" [ref=e1] [box=16,80,200,36]',
      '- link "我的任务" [ref=e3] [box=16,160,200,36]',
      '- link "待我审批" [ref=e4] [box=16,200,200,36]',
      '- status "AI 团队运行正常" [ref=e6] [box=320,20,160,28]',
      '- textbox "描述你想交给 AI 团队完成的工作" [ref=e7] [box=320,160,760,110]',
      '- button "交给 AI 团队规划" [ref=e8] [box=920,290,160,38]',
    ].join('\n');
    const navFindings = evaluateDeterministicSnapshotUxRules({
      area: 'home',
      pageLabel: 'Workspace Home (#/home)',
      viewport: '1440x900',
      snapshotText: missingNavSnapshot,
      snapshotCallId: 'snap-home-nav-fail',
      screenshotCallId: 'shot-home-nav-fail',
      screenshotPath: shotPathWindowsStyle,
    });
    expect(navFindings.map((f) => f.id)).toEqual(['UX-QA-NAV-01']);
    expect(navFindings[0]).toMatchObject({
      evidenceCallIds: ['snap-home-nav-fail'],
      screenshotCallId: 'shot-home-nav-fail',
      screenshotPath: expectedPortablePath,
    });
    expect(navFindings[0]?.summary).toContain('AI 总台');
    expect(navFindings[0]?.summary).toContain('系统设置');

    // Rule 1 — Jargon & raw technical identifiers (UUID, stack trace, raw internal tokens)
    const jargonDefectSnapshot = [
      cleanHomeSnapshot,
      '- generic: "任务 550e8400-e29b-41d4-a716-446655440000 处于 WAITING_CLARIFICATION / SUBMITTED_FOR_VERIFICATION / DISPATCHED / QUEUED"',
      '- generic: "TypeError: Cannot read properties of undefined"',
      '- generic: "    at renderTaskCard (http://127.0.0.1:45678/assets/index.js:42:13)"',
    ].join('\n');
    const jargonFindings = evaluateDeterministicSnapshotUxRules({
      area: 'home',
      pageLabel: 'Workspace Home (#/home)',
      viewport: '1440x900',
      snapshotText: jargonDefectSnapshot,
      snapshotCallId: 'snap-jargon-fail',
      screenshotCallId: 'shot-jargon-fail',
      screenshotPath: shotPathWindowsStyle,
    });
    expect(jargonFindings.some((f) => f.id === 'UX-QA-JARGON-01')).toBe(true);
    const jargonFinding = jargonFindings.find((f) => f.id === 'UX-QA-JARGON-01')!;
    expect(jargonFinding).toMatchObject({
      severity: 'P1',
      evidenceCallIds: ['snap-jargon-fail'],
      screenshotCallId: 'shot-jargon-fail',
      screenshotPath: expectedPortablePath,
    });
    expect(jargonFinding.summary).toContain('UUID(');
    expect(jargonFinding.summary).toContain('StackTrace(');
    expect(jargonFinding.summary).toContain('InternalToken(');

    // Clean snapshot with UUID only inside Playwright /url: metadata (NOT visible to users) passes Rule 1
    const cleanTasksSnapshot = [
      '- Page URL: http://127.0.0.1:45678/#/tasks',
      '- heading "我的任务" [level=1] [ref=e1] [box=280,60,160,32]',
      '- tab "全部任务 2" [ref=e2] [box=280,120,100,32]',
      '- tab "已完成 1" [ref=e3] [box=390,120,100,32]',
      '- tab "已失败 1" [ref=e4] [box=500,120,100,32]',
      '- searchbox "搜索任务标题、目标或步骤名称" [ref=e5] [box=280,170,320,36]',
      '- button "新建 AI 工作委托" [ref=e6] [box=1120,60,160,36]',
      '- link "季度渠道预算分析" [ref=e7] [box=280,240,300,30]:',
      '  - /url: "#/tasks/550e8400-e29b-41d4-a716-446655440000"',
    ].join('\n');
    expect(
      evaluateDeterministicSnapshotUxRules({
        area: 'tasks',
        pageLabel: 'My Tasks (#/tasks)',
        viewport: '1440x900',
        snapshotText: cleanTasksSnapshot,
        snapshotCallId: 'snap-tasks-ok',
        screenshotCallId: 'shot-tasks-ok',
        screenshotPath: shotPathWindowsStyle,
      }),
    ).toEqual([]);

    // Rule 2 — Mixed language in Chinese Operations views (failing vs passing)
    const mixedLangOpsSnapshot = [
      '- Page URL: http://127.0.0.1:45678/#/ops/agents',
      '- status "运行中" [ref=e1] [box=320,20,100,28]',
      '- link "Agents & Org" [ref=e2] [box=16,80,200,36]',
      '- heading "Capabilities & Skills" [level=2] [ref=e3] [box=300,80,260,32]',
      '- link "Models & Routing" [ref=e4] [box=16,120,200,36]',
      '- link "Governance & Security" [ref=e5] [box=16,160,200,36]',
      '- button "Emergency Stop" [ref=e6] [box=1160,20,140,36]',
      '- button "Rearm System" [ref=e7] [box=1000,20,140,36]',
    ].join('\n');
    const langFindings = evaluateDeterministicSnapshotUxRules({
      area: 'ops',
      pageLabel: 'Operations (#/ops/agents)',
      viewport: '1440x900',
      snapshotText: mixedLangOpsSnapshot,
      snapshotCallId: 'snap-ops-lang-fail',
      screenshotCallId: 'shot-ops-lang-fail',
      screenshotPath: shotPathWindowsStyle,
    });
    expect(langFindings.map((f) => f.id)).toEqual(['UX-QA-LANG-01']);
    expect(langFindings[0]).toMatchObject({
      severity: 'P1',
      evidenceCallIds: ['snap-ops-lang-fail'],
      screenshotCallId: 'shot-ops-lang-fail',
      screenshotPath: expectedPortablePath,
    });
    expect(langFindings[0]?.summary).toContain('Agents & Org');
    expect(langFindings[0]?.summary).toContain('Capabilities & Skills');
    expect(langFindings[0]?.summary).toContain('Emergency Stop');
    expect(langFindings[0]?.summary).toContain('Rearm System');

    const cleanChineseOpsSnapshot = [
      '- Page URL: http://127.0.0.1:45678/#/ops/agents',
      '- status "运行中" [ref=e1] [box=320,20,100,28]',
      '- link "智能体与组织" [ref=e2] [box=16,80,200,36]',
      '- link "能力与 MCP" [ref=e3] [box=16,120,200,36]',
      '- link "模型与路由" [ref=e4] [box=16,160,200,36]',
      '- link "治理与安全" [ref=e5] [box=16,200,200,36]',
      '- heading "智能体与组织架构" [level=2] [ref=e6] [box=300,80,260,32]',
      '- tab "组织架构与服务 (Organization & Services)" [ref=e7] [box=300,130,280,32]',
      '- button "刷新视图" [ref=e8] [box=1200,80,100,36]',
      '- button "紧急止停" [ref=e9] [box=1160,20,120,36]',
    ].join('\n');
    expect(
      evaluateDeterministicSnapshotUxRules({
        area: 'ops',
        pageLabel: 'Operations (#/ops/agents)',
        viewport: '1440x900',
        snapshotText: cleanChineseOpsSnapshot,
        snapshotCallId: 'snap-ops-ok',
        screenshotCallId: 'shot-ops-ok',
        screenshotPath: shotPathWindowsStyle,
      }),
    ).toEqual([]);

    // Rule 3 — Status clarity (contradictory wording, raw status enum, missing status indicator)
    const contradictoryStatusSnapshot = [
      cleanTasksSnapshot,
      '- article "外部数据源采集异常演练" [ref=e20] [box=280,320,600,120]:',
      '  - generic: "执行失败 · 验收中"',
    ].join('\n');
    const statusContradictionFindings = evaluateDeterministicSnapshotUxRules({
      area: 'tasks',
      pageLabel: 'My Tasks (#/tasks)',
      viewport: '1440x900',
      snapshotText: contradictoryStatusSnapshot,
      snapshotCallId: 'snap-status-contradict',
      screenshotCallId: 'shot-status-contradict',
      screenshotPath: shotPathWindowsStyle,
    });
    expect(statusContradictionFindings.map((f) => f.id)).toEqual(['UX-QA-STATUS-01']);
    expect(statusContradictionFindings[0]).toMatchObject({
      severity: 'P1',
      evidenceCallIds: ['snap-status-contradict'],
      screenshotCallId: 'shot-status-contradict',
      screenshotPath: expectedPortablePath,
    });

    const missingStatusHomeSnapshot = cleanHomeSnapshot.replace(
      '- status "AI 团队运行正常" [ref=e6] [box=320,20,160,28]\n',
      '',
    );
    const missingStatusFindings = evaluateDeterministicSnapshotUxRules({
      area: 'home',
      pageLabel: 'Workspace Home (#/home)',
      viewport: '1440x900',
      snapshotText: missingStatusHomeSnapshot,
      snapshotCallId: 'snap-status-missing',
      screenshotCallId: 'shot-status-missing',
      screenshotPath: shotPathWindowsStyle,
    });
    expect(missingStatusFindings.map((f) => f.id)).toEqual(['UX-QA-STATUS-01']);

    // Rule 4 — Missing next-step affordances (Home missing composer/submit, Approvals missing CTA)
    const homeMissingComposerSnapshot = [
      '- Page URL: http://127.0.0.1:45678/#/home',
      '- link "AI 总台" [ref=e2] [box=16,120,200,36]',
      '- link "我的任务" [ref=e3] [box=16,160,200,36]',
      '- link "待我审批" [ref=e4] [box=16,200,200,36]',
      '- link "系统设置" [ref=e5] [box=16,240,200,36]',
      '- status "AI 团队运行正常" [ref=e6] [box=320,20,160,28]',
    ].join('\n');
    const homeNextStepFindings = evaluateDeterministicSnapshotUxRules({
      area: 'home',
      pageLabel: 'Workspace Home (#/home)',
      viewport: '1440x900',
      snapshotText: homeMissingComposerSnapshot,
      snapshotCallId: 'snap-nextstep-home',
      screenshotCallId: 'shot-nextstep-home',
      screenshotPath: shotPathWindowsStyle,
    });
    expect(homeNextStepFindings.map((f) => f.id)).toEqual(['UX-QA-NEXTSTEP-01']);
    expect(homeNextStepFindings[0]).toMatchObject({
      severity: 'P1',
      evidenceCallIds: ['snap-nextstep-home'],
      screenshotCallId: 'shot-nextstep-home',
      screenshotPath: expectedPortablePath,
    });

    const approvalsMissingCtaSnapshot = [
      '- Page URL: http://127.0.0.1:45678/#/approvals',
      '- heading "待我审批" [level=1] [ref=e1] [box=280,60,160,32]',
      '- link "工作台" [ref=e2] [box=16,80,200,36]',
      '- article "外部邮件审批单" [ref=e3] [box=280,140,680,140]:',
      '  - generic: "待批准 · AI 探索审批：对外合作邮件确认"',
    ].join('\n');
    const approvalsNextStepFindings = evaluateDeterministicSnapshotUxRules({
      area: 'approvals',
      pageLabel: 'Approvals (#/approvals)',
      viewport: '1440x900',
      snapshotText: approvalsMissingCtaSnapshot,
      snapshotCallId: 'snap-nextstep-approvals',
      screenshotCallId: 'shot-nextstep-approvals',
      screenshotPath: shotPathWindowsStyle,
    });
    expect(approvalsNextStepFindings.map((f) => f.id)).toEqual(['UX-QA-NEXTSTEP-01']);

    const cleanApprovalsSnapshot = [
      approvalsMissingCtaSnapshot,
      '- button "展开核对完整业务条款" [ref=e4] [box=300,240,200,36]',
      '- button "确认批准执行" [ref=e5] [box=520,240,140,36]',
    ].join('\n');
    expect(
      evaluateDeterministicSnapshotUxRules({
        area: 'approvals',
        pageLabel: 'Approvals (#/approvals)',
        viewport: '1440x900',
        snapshotText: cleanApprovalsSnapshot,
        snapshotCallId: 'snap-approvals-ok',
        screenshotCallId: 'shot-approvals-ok',
        screenshotPath: shotPathWindowsStyle,
      }),
    ).toEqual([]);

    // Rule 5 — Overflow / clipping cues (Playwright [box=...] AND structured overflowEvidence)
    const overflowBoxSnapshot = [
      cleanHomeSnapshot,
      '- button "超宽操作按钮" [ref=e99] [box=1320,340,260,38]',
    ].join('\n');
    const boxOverflowFindings = evaluateDeterministicSnapshotUxRules({
      area: 'home',
      pageLabel: 'Workspace Home (#/home)',
      viewport: '1440x900',
      snapshotText: overflowBoxSnapshot,
      snapshotCallId: 'snap-overflow-box',
      screenshotCallId: 'shot-overflow-box',
      screenshotPath: shotPathWindowsStyle,
    });
    expect(boxOverflowFindings.map((f) => f.id)).toEqual(['UX-QA-OVERFLOW-01']);
    expect(boxOverflowFindings[0]).toMatchObject({
      severity: 'P2',
      evidenceCallIds: ['snap-overflow-box'],
      screenshotCallId: 'shot-overflow-box',
      screenshotPath: expectedPortablePath,
    });
    expect(boxOverflowFindings[0]?.summary).toContain('超出视口右边界');

    const structuredOverflowFindings = evaluateDeterministicSnapshotUxRules({
      area: 'home',
      pageLabel: 'Workspace Home (#/home)',
      viewport: '1440x900',
      snapshotText: cleanHomeSnapshot,
      snapshotCallId: 'snap-overflow-struct',
      screenshotCallId: 'shot-overflow-struct',
      screenshotPath: shotPathWindowsStyle,
      overflowEvidence: {
        viewportWidth: 1440,
        documentScrollWidth: 1620,
        clippedControls: [{ label: '交给 AI 团队规划', reason: 'right edge clipped by container' }],
      },
    });
    expect(structuredOverflowFindings.map((f) => f.id)).toEqual(['UX-QA-OVERFLOW-01']);
    expect(structuredOverflowFindings[0]?.summary).toContain('scrollWidth=1620px');
    expect(structuredOverflowFindings[0]?.summary).toContain('交给 AI 团队规划');

    // Clean overflowEvidence within viewport bounds -> 0 findings
    expect(
      evaluateDeterministicSnapshotUxRules({
        area: 'home',
        pageLabel: 'Workspace Home (#/home)',
        viewport: '1440x900',
        snapshotText: cleanHomeSnapshot,
        snapshotCallId: 'snap-overflow-clean',
        screenshotCallId: 'shot-overflow-clean',
        screenshotPath: shotPathWindowsStyle,
        overflowEvidence: {
          viewportWidth: 1440,
          documentScrollWidth: 1440,
          clippedControls: [],
        },
      }),
    ).toEqual([]);
  });

  it('requires main-view-specific destination landmarks (rejecting shared sidebar nav with empty main) and mandatory verified PNG per observed page (F-002)', () => {
    const sharedWorkspaceSidebarChrome = [
      '- generic [ref=f1e12]:',
      '  - complementary "主导航" [ref=f1e13]:',
      '    - navigation "工作空间页面" [ref=f1e24]:',
      '      - link "工作台" [ref=f1e25] [cursor=pointer]:',
      '        - /url: "#/home"',
      '      - link "AI 总台" [ref=f1e32] [cursor=pointer]:',
      '        - /url: "#/conversations"',
      '      - link "我的任务" [active] [ref=f1e39] [cursor=pointer]:',
      '        - /url: "#/tasks"',
      '      - link "待我审批 2" [ref=f1e46] [cursor=pointer]:',
      '        - /url: "#/approvals"',
      '        - generic [ref=f1e47]: 待我审批',
      '        - generic [ref=f1e53]: "2"',
      '      - link "交付中心" [ref=f1e54] [cursor=pointer]:',
      '        - /url: "#/deliverables"',
      '      - link "系统设置" [ref=f1e60] [cursor=pointer]:',
      '        - /url: "#/settings"',
      '  - generic [ref=f1e84]:',
      '    - banner [ref=f1e85]:',
      '      - heading "OPC Browser QA Co" [level=1] [ref=f1e88]',
      '    - main [ref=f1e110]:',
    ].join('\n');

    const blankMainTasksSnapshot = [
      '### Page',
      '- Page URL: http://127.0.0.1:45678/#/tasks',
      '- Page Title: OPC OS — Founder Console v1.3',
      '### Snapshot',
      '```yaml',
      sharedWorkspaceSidebarChrome,
      '```',
    ].join('\n');

    const blankMainApprovalsSnapshot = [
      '### Page',
      '- Page URL: http://127.0.0.1:45678/#/approvals',
      '- Page Title: OPC OS — Founder Console v1.3',
      '### Snapshot',
      '```yaml',
      sharedWorkspaceSidebarChrome,
      '```',
    ].join('\n');

    const navOnlyWithoutMainWrapperSnapshot = [
      '- Page URL: http://127.0.0.1:45678/#/tasks',
      '- link "工作台" [ref=e1]',
      '- link "AI 总台" [ref=e2]',
      '- link "我的任务" [ref=e3]',
      '- link "待我审批 2" [ref=e4]',
      '- link "交付中心" [ref=e5]',
      '- link "系统设置" [ref=e6]',
    ].join('\n');

    // (a) Blank main view + full shared Workspace sidebar nav MUST fail main-view verification
    expect(verifyObservedRouteMainContent('tasks', blankMainTasksSnapshot)).toEqual({
      verified: false,
      matchedLandmark: null,
    });
    expect(verifyObservedRouteMainContent('approvals', blankMainApprovalsSnapshot)).toEqual({
      verified: false,
      matchedLandmark: null,
    });
    expect(verifyObservedRouteMainContent('home', blankMainTasksSnapshot)).toEqual({
      verified: false,
      matchedLandmark: null,
    });
    expect(verifyObservedRouteMainContent('tasks', navOnlyWithoutMainWrapperSnapshot)).toEqual({
      verified: false,
      matchedLandmark: null,
    });
    expect(verifyObservedRouteMainContent('approvals', navOnlyWithoutMainWrapperSnapshot)).toEqual({
      verified: false,
      matchedLandmark: null,
    });

    // Valid main-view snapshots for all 4 required routes
    const validHomeSnapshot = [
      '### Page',
      '- Page URL: http://127.0.0.1:45678/#/home',
      '### Snapshot',
      '```yaml',
      sharedWorkspaceSidebarChrome,
      '      - region "欢迎概览" [ref=f1e112]:',
      '        - heading "你好，Founder QA" [level=2] [ref=f1e114]',
      '      - form "向 AI 团队发起新工作" [ref=f1e126]:',
      '        - textbox "描述你想交给 AI 团队完成的工作" [ref=f1e140]',
      '        - button "交给 AI 团队规划" [disabled]',
      '```',
    ].join('\n');

    const validTasksSnapshot = [
      '### Page',
      '- Page URL: http://127.0.0.1:45678/#/tasks',
      '### Snapshot',
      '```yaml',
      sharedWorkspaceSidebarChrome,
      '      - heading "我的任务" [level=1] [ref=f1e261]',
      '      - button "新建 AI 工作委托" [ref=f1e266]',
      '      - region "任务筛选与检索" [ref=f1e268]:',
      '        - tablist "任务状态分类筛选" [ref=f1e271]',
      '```',
    ].join('\n');

    const validApprovalsSnapshot = [
      '### Page',
      '- Page URL: http://127.0.0.1:45678/#/approvals',
      '### Snapshot',
      '```yaml',
      sharedWorkspaceSidebarChrome,
      '      - heading "待我审批" [level=1] [ref=f1e377]',
      '      - button "刷新待办队列" [ref=f1e382]',
      '      - tablist "待我审批队列分类" [ref=f1e385]',
      '```',
    ].join('\n');

    const validOpsAgentsSnapshot = [
      '### Page',
      '- Page URL: http://127.0.0.1:45678/#/ops/agents',
      '### Snapshot',
      '```yaml',
      '- generic [ref=f1e439]:',
      '  - complementary "AI 运维空间导航" [ref=f1e440]:',
      '    - navigation "运维功能模块" [ref=f1e453]:',
      '      - link "智能体与组织" [ref=f1e455]',
      '  - generic [ref=f1e534]:',
      '    - main [ref=f1e567]:',
      '      - heading "智能体与组织架构" [level=2] [ref=f1e572]',
      '      - tablist "Agent and Organization sub-views" [ref=f1e577]',
      '```',
    ].join('\n');

    const homeCheck = verifyObservedRouteMainContent('home', validHomeSnapshot);
    const tasksCheck = verifyObservedRouteMainContent('tasks', validTasksSnapshot);
    const approvalsCheck = verifyObservedRouteMainContent('approvals', validApprovalsSnapshot);
    const opsCheck = verifyObservedRouteMainContent('ops-agents', validOpsAgentsSnapshot);

    expect(homeCheck).toEqual({ verified: true, matchedLandmark: 'form "向 AI 团队发起新工作"' });
    expect(tasksCheck).toEqual({ verified: true, matchedLandmark: 'heading "我的任务"' });
    expect(approvalsCheck).toEqual({ verified: true, matchedLandmark: 'heading "待我审批"' });
    expect(opsCheck).toEqual({ verified: true, matchedLandmark: 'heading "智能体与组织架构"' });

    // Cross-route mismatch MUST fail (e.g., Home main view does NOT satisfy Tasks or Approvals)
    expect(verifyObservedRouteMainContent('tasks', validHomeSnapshot).verified).toBe(false);
    expect(verifyObservedRouteMainContent('approvals', validTasksSnapshot).verified).toBe(false);
    expect(verifyObservedRouteMainContent('ops-agents', validApprovalsSnapshot).verified).toBe(false);

    const makeSnapCall = (callId: string, outputText: string): RecordedMcpCallEntry => ({
      callId,
      toolName: 'mcp.qa_browser.browser_snapshot',
      arguments: { boxes: true },
      durationMs: 12,
      outerIsError: false,
      remoteIsError: false,
      rejectedByPolicy: false,
      thrownError: null,
      outputText,
      capturedImageCount: 0,
    });

    const makeShotCall = (
      callId: string,
      overrides: Partial<RecordedMcpCallEntry> = {},
    ): RecordedMcpCallEntry => ({
      callId,
      toolName: 'mcp.qa_browser.browser_take_screenshot',
      arguments: {},
      durationMs: 35,
      outerIsError: false,
      remoteIsError: false,
      rejectedByPolicy: false,
      thrownError: null,
      outputText: '[image: image/png]',
      capturedImageCount: 1,
      ...overrides,
    });

    const baseObservedPages: readonly ObservedVisitedPage[] = [
      {
        routeId: 'home',
        url: 'http://127.0.0.1:45678/#/home',
        hashRoute: '#/home',
        title: 'OPC OS',
        snapshotCallId: 'snap-home',
        screenshotCallId: 'shot-home',
        screenshotPath: '/tmp/qa-shot-01-home.png',
        expectedRoute: '#/home',
        routeMatched: true,
        contentVerified: homeCheck.verified,
        matchedLandmark: homeCheck.matchedLandmark,
      },
      {
        routeId: 'tasks',
        url: 'http://127.0.0.1:45678/#/tasks',
        hashRoute: '#/tasks',
        title: 'OPC OS',
        snapshotCallId: 'snap-tasks',
        screenshotCallId: 'shot-tasks',
        screenshotPath: '/tmp/qa-shot-02-tasks.png',
        expectedRoute: '#/tasks',
        routeMatched: true,
        contentVerified: tasksCheck.verified,
        matchedLandmark: tasksCheck.matchedLandmark,
      },
      {
        routeId: 'approvals',
        url: 'http://127.0.0.1:45678/#/approvals',
        hashRoute: '#/approvals',
        title: 'OPC OS',
        snapshotCallId: 'snap-approvals',
        screenshotCallId: 'shot-approvals',
        screenshotPath: '/tmp/qa-shot-03-approvals.png',
        expectedRoute: '#/approvals',
        routeMatched: true,
        contentVerified: approvalsCheck.verified,
        matchedLandmark: approvalsCheck.matchedLandmark,
      },
      {
        routeId: 'ops-agents',
        url: 'http://127.0.0.1:45678/#/ops/agents',
        hashRoute: '#/ops/agents',
        title: 'OPC OS',
        snapshotCallId: 'snap-ops',
        screenshotCallId: 'shot-ops',
        screenshotPath: '/tmp/qa-shot-04-ops.png',
        expectedRoute: '#/ops/agents',
        routeMatched: true,
        contentVerified: opsCheck.verified,
        matchedLandmark: opsCheck.matchedLandmark,
      },
    ];

    const baseRecordedCalls: readonly RecordedMcpCallEntry[] = [
      makeSnapCall('snap-home', validHomeSnapshot),
      makeShotCall('shot-home'),
      makeSnapCall('snap-tasks', validTasksSnapshot),
      makeShotCall('shot-tasks'),
      makeSnapCall('snap-approvals', validApprovalsSnapshot),
      makeShotCall('shot-approvals'),
      makeSnapCall('snap-ops', validOpsAgentsSnapshot),
      makeShotCall('shot-ops'),
    ];

    const baseSavedScreenshots = [
      { callId: 'shot-home', path: '/tmp/qa-shot-01-home.png', byteLength: 1024, mimeType: 'image/png' as const },
      { callId: 'shot-tasks', path: '/tmp/qa-shot-02-tasks.png', byteLength: 1024, mimeType: 'image/png' as const },
      { callId: 'shot-approvals', path: '/tmp/qa-shot-03-approvals.png', byteLength: 1024, mimeType: 'image/png' as const },
      { callId: 'shot-ops', path: '/tmp/qa-shot-04-ops.png', byteLength: 1024, mimeType: 'image/png' as const },
    ];

    // Valid all-4-page run with verified main-view landmarks & saved PNGs passes cleanly
    expect(() =>
      assertAllObservedPagesVerifiedWithScreenshots({
        observedPages: baseObservedPages,
        recordedCalls: baseRecordedCalls,
        savedScreenshots: baseSavedScreenshots,
      }),
    ).not.toThrow();

    const expectValidationError = (fn: () => void): void => {
      let caught: unknown;
      try {
        fn();
      } catch (err) {
        caught = err;
      }
      expect(caught).toMatchObject({ name: 'OpcError', code: 'VALIDATION_ERROR' });
    };

    // Blank main view on #/tasks (even with shared sidebar nav) -> REJECTED (unverified AND forged-flag)
    expectValidationError(() =>
      assertAllObservedPagesVerifiedWithScreenshots({
        observedPages: baseObservedPages.map((p) =>
          p.routeId === 'tasks' ? { ...p, contentVerified: false, matchedLandmark: null } : p,
        ),
        recordedCalls: baseRecordedCalls.map((c) =>
          c.callId === 'snap-tasks' ? makeSnapCall('snap-tasks', blankMainTasksSnapshot) : c,
        ),
        savedScreenshots: baseSavedScreenshots,
      }),
    );
    expectValidationError(() =>
      assertAllObservedPagesVerifiedWithScreenshots({
        observedPages: baseObservedPages, // even if caller tries to forge contentVerified=true
        recordedCalls: baseRecordedCalls.map((c) =>
          c.callId === 'snap-approvals'
            ? makeSnapCall('snap-approvals', blankMainApprovalsSnapshot)
            : c,
        ),
        savedScreenshots: baseSavedScreenshots,
      }),
    );

    // (b) Screenshot call produced NO saved PNG (empty savedScreenshots for shot-approvals) -> REJECTED (never silently skipped!)
    expectValidationError(() =>
      assertAllObservedPagesVerifiedWithScreenshots({
        observedPages: baseObservedPages,
        recordedCalls: baseRecordedCalls,
        savedScreenshots: baseSavedScreenshots.filter((s) => s.callId !== 'shot-approvals'),
      }),
    );

    // Errored screenshot call (remoteIsError=true) -> REJECTED even if bytes exist
    expectValidationError(() =>
      assertAllObservedPagesVerifiedWithScreenshots({
        observedPages: baseObservedPages,
        recordedCalls: baseRecordedCalls.map((c) =>
          c.callId === 'shot-tasks' ? makeShotCall('shot-tasks', { remoteIsError: true }) : c,
        ),
        savedScreenshots: baseSavedScreenshots,
      }),
    );

    // Missing screenshotCallId (null) or non-PNG / 0-byte screenshot -> REJECTED
    expectValidationError(() =>
      assertAllObservedPagesVerifiedWithScreenshots({
        observedPages: baseObservedPages.map((p) =>
          p.routeId === 'ops-agents' ? { ...p, screenshotCallId: null, screenshotPath: null } : p,
        ),
        recordedCalls: baseRecordedCalls,
        savedScreenshots: baseSavedScreenshots,
      }),
    );
    expectValidationError(() =>
      assertAllObservedPagesVerifiedWithScreenshots({
        observedPages: baseObservedPages,
        recordedCalls: baseRecordedCalls,
        savedScreenshots: baseSavedScreenshots.map((s) =>
          s.callId === 'shot-home' ? { ...s, byteLength: 0 } : s,
        ),
      }),
    );
    expectValidationError(() =>
      assertAllObservedPagesVerifiedWithScreenshots({
        observedPages: baseObservedPages,
        recordedCalls: baseRecordedCalls,
        savedScreenshots: baseSavedScreenshots.map((s) =>
          s.callId === 'shot-home' ? { ...s, mimeType: 'image/jpeg' as const } : s,
        ),
      }),
    );
  });

  // -------------------------------------------------------------------------
  // Batch 5.3 Workstream A — Conservative Bracketed Correlation, 7-Field
  // Validation, 16-Route Identity, Suite Spend Controls & MCP Isolation
  // -------------------------------------------------------------------------

  it('captures silent pre/post bracketed snapshot probes on RecordingMcpGateway.browser_take_screenshot without polluting recorded calls or LLM turns', async () => {
    const qaServerId = 'qa_browser';
    const fixtureOrigin = 'http://127.0.0.1:41234';
    const delegatedCallIds: string[] = [];
    const snapText = [
      '- Page URL: http://127.0.0.1:41234/#/tasks',
      '- main [ref=e1]:',
      '  - heading "我的任务" [level=1] [ref=e2]',
    ].join('\n');

    const delegate: McpGatewayPort = {
      listTools: async () => buildCanonicalFakeTools(qaServerId),
      callTool: async (req) => {
        delegatedCallIds.push(`${req.callId}:${req.toolName}`);
        if (req.toolName === `mcp.${qaServerId}.browser_snapshot`) {
          return {
            callId: req.callId,
            toolName: req.toolName,
            output: { text: snapText, isError: false },
            isError: false,
            durationMs: 5,
            costMicroUsd: nonNegativeMicroUsd(0n),
          };
        }
        return {
          callId: req.callId,
          toolName: req.toolName,
          output: { text: '[image: image/png]', isError: false },
          isError: false,
          durationMs: 12,
          costMicroUsd: nonNegativeMicroUsd(0n),
        };
      },
    };

    const recorder = new RecordingMcpGateway({
      delegate,
      qaServerId,
      fixtureOrigin,
    });
    await recorder.listTools();

    await recorder.callTool({
      callId: 'shot-probe-1',
      toolName: `mcp.${qaServerId}.browser_take_screenshot`,
      arguments: {},
    });

    // Delegate saw pre-probe, screenshot, post-probe; recorder only recorded the single screenshot call!
    expect(delegatedCallIds).toEqual([
      `internal-pre-shot-probe:shot-probe-1:mcp.${qaServerId}.browser_snapshot`,
      `shot-probe-1:mcp.${qaServerId}.browser_take_screenshot`,
      `internal-post-shot-probe:shot-probe-1:mcp.${qaServerId}.browser_snapshot`,
    ]);
    const records = recorder.getRecords();
    expect(records).toHaveLength(1);
    expect(records[0]?.callId).toBe('shot-probe-1');
    expect(records[0]?.preScreenshotSnapshotText).toBe(snapText);
    expect(records[0]?.postScreenshotSnapshotText).toBe(snapText);

    // Graceful fallback when probe fails on a minimal mock delegate
    const failingProbeDelegate: McpGatewayPort = {
      listTools: async () => buildCanonicalFakeTools(qaServerId),
      callTool: async (req) => {
        if (req.toolName === `mcp.${qaServerId}.browser_snapshot`) {
          throw new Error('snapshot unsupported');
        }
        return {
          callId: req.callId,
          toolName: req.toolName,
          output: { text: '[image: image/png]', isError: false },
          isError: false,
          durationMs: 5,
          costMicroUsd: nonNegativeMicroUsd(0n),
        };
      },
    };
    const fallbackRecorder = new RecordingMcpGateway({
      delegate: failingProbeDelegate,
      qaServerId,
      fixtureOrigin,
    });
    await fallbackRecorder.callTool({
      callId: 'shot-fallback-1',
      toolName: `mcp.${qaServerId}.browser_take_screenshot`,
      arguments: {},
    });
    expect(fallbackRecorder.getRecords()).toHaveLength(1);
    expect(fallbackRecorder.getRecords()[0]?.preScreenshotSnapshotText).toBeNull();
    expect(fallbackRecorder.getRecords()[0]?.postScreenshotSnapshotText).toBeNull();
  });

  it('correlates multi-page screenshots conservatively without firstPngShot reuse, rejects wait/error epochs, same-route async drift, cross-task & viewport mismatches', () => {
    const taskUuid1 = '11111111-1111-4111-8111-111111111111';
    const taskUuid2 = '22222222-2222-4222-8222-222222222222';

    const homeSnap = (refSuffix = '1') =>
      [
        '- Page URL: http://127.0.0.1:45678/#/home',
        `- main [ref=e${refSuffix}]:`,
        `  - region "欢迎概览" [ref=e${refSuffix}0] [box=10,10,400,80]`,
        `  - form "向 AI 团队发起新工作" [ref=e${refSuffix}1]`,
      ].join('\n');

    const task1SnapLoading = [
      `- Page URL: http://127.0.0.1:45678/#/tasks/${taskUuid1}`,
      '- main [ref=e1]:',
      '  - region "任务概况" [ref=e2]:',
      '    - generic: "加载中…"',
    ].join('\n');

    const task1SnapLoaded = [
      `- Page URL: http://127.0.0.1:45678/#/tasks/${taskUuid1}`,
      '- main [ref=e1]:',
      '  - region "任务概况" [ref=e2]:',
      '    - heading "季度渠道复盘" [level=1] [ref=e3]',
    ].join('\n');

    const task2Snap = [
      `- Page URL: http://127.0.0.1:45678/#/tasks/${taskUuid2}`,
      '- main [ref=e1]:',
      '  - region "任务概况" [ref=e2]:',
      '    - heading "竞品分析任务" [level=1] [ref=e3]',
    ].join('\n');

    const approvalsSnap = [
      '- Page URL: http://127.0.0.1:45678/#/approvals?tab=history',
      '- main [ref=e1]:',
      '  - heading "待我审批" [level=1] [ref=e2]',
    ].join('\n');

    // Volatile [ref=...] and [box=...] changes produce identical main-view content hashes
    expect(computeNormalizedMainContentHash(homeSnap('1'))).toBe(
      computeNormalizedMainContentHash(homeSnap('99')),
    );
    // Same-route async content change produces distinct hashes
    expect(computeNormalizedMainContentHash(task1SnapLoading)).not.toBe(
      computeNormalizedMainContentHash(task1SnapLoaded),
    );

    const makeCall = (
      callId: string,
      remote: string,
      extra: Partial<RecordedMcpCallEntry> = {},
    ): RecordedMcpCallEntry => ({
      callId,
      toolName: `mcp.qa_browser.${remote}`,
      arguments: {},
      durationMs: 10,
      outerIsError: false,
      remoteIsError: false,
      rejectedByPolicy: false,
      thrownError: null,
      outputText: '',
      capturedImageCount: remote === 'browser_take_screenshot' ? 1 : 0,
      ...extra,
    });

    const recordedCalls: readonly RecordedMcpCallEntry[] = [
      // Page 1: Home (bracketed with volatile ref change -> valid!)
      makeCall('snap-home', 'browser_snapshot', { outputText: homeSnap('1') }),
      makeCall('shot-home', 'browser_take_screenshot', {
        preScreenshotSnapshotText: homeSnap('1'),
        postScreenshotSnapshotText: homeSnap('99'),
      }),
      // Navigate to Task 1 -> same-route async drift during capture -> AMBIGUOUS/UNBOUND
      makeCall('nav-t1', 'browser_navigate', {
        arguments: { url: `http://127.0.0.1:45678/#/tasks/${taskUuid1}` },
      }),
      makeCall('snap-t1-drift', 'browser_snapshot', { outputText: task1SnapLoading }),
      makeCall('shot-t1-drift', 'browser_take_screenshot', {
        preScreenshotSnapshotText: task1SnapLoading,
        postScreenshotSnapshotText: task1SnapLoaded,
      }),
      // Wait for async settle -> explicit shot without bracketed probes or epoch snapshot -> UNBOUND
      makeCall('wait-t1', 'browser_wait_for', { arguments: { time: 1 } }),
      makeCall('shot-after-wait-unbound', 'browser_take_screenshot'),
      // Stable Task 1 explicit bracket (snap -> shot -> snap)
      makeCall('snap-t1-pre', 'browser_snapshot', { outputText: task1SnapLoaded }),
      makeCall('shot-t1-stable', 'browser_take_screenshot'),
      makeCall('snap-t1-post', 'browser_snapshot', { outputText: task1SnapLoaded }),
      // Resize to mobile 390x844 and navigate to Task 2
      makeCall('resize-mobile', 'browser_resize', { arguments: { width: 390, height: 844 } }),
      makeCall('nav-t2', 'browser_navigate', {
        arguments: { url: `http://127.0.0.1:45678/#/tasks/${taskUuid2}` },
      }),
      makeCall('snap-t2-mobile', 'browser_snapshot', { outputText: task2Snap }),
      makeCall('shot-t2-mobile', 'browser_take_screenshot', {
        preScreenshotSnapshotText: task2Snap,
        postScreenshotSnapshotText: task2Snap,
      }),
      // Errored call between snapshot and screenshot -> UNBOUND
      makeCall('nav-appr', 'browser_navigate', {
        arguments: { url: 'http://127.0.0.1:45678/#/approvals?tab=history' },
      }),
      makeCall('snap-appr-no-shot', 'browser_snapshot', { outputText: approvalsSnap }),
      makeCall('err-click', 'browser_click', {
        arguments: { target: 'e99' },
        remoteIsError: true,
      }),
      makeCall('shot-after-err-unbound', 'browser_take_screenshot'),
    ];

    const savedScreenshots = [
      { callId: 'shot-home', path: '/tmp/shot-home.png', byteLength: 2048, mimeType: 'image/png' as const },
      { callId: 'shot-t1-drift', path: '/tmp/shot-t1-drift.png', byteLength: 2048, mimeType: 'image/png' as const },
      { callId: 'shot-after-wait-unbound', path: '/tmp/shot-wait.png', byteLength: 2048, mimeType: 'image/png' as const },
      { callId: 'shot-t1-stable', path: '/tmp/shot-t1-stable.png', byteLength: 2048, mimeType: 'image/png' as const },
      { callId: 'shot-t2-mobile', path: '/tmp/shot-t2-mobile.png', byteLength: 2048, mimeType: 'image/png' as const },
      { callId: 'shot-after-err-unbound', path: '/tmp/shot-err.png', byteLength: 2048, mimeType: 'image/png' as const },
    ];

    const corr = correlateLiveObservedPagesAndScreenshots({
      recordedCalls,
      savedScreenshots,
      requireBracketedScreenshots: true,
    });

    // Only the 3 stable bracketed screenshots bound (zero firstPngShot reuse!)
    expect([...corr.boundScreenshotsByCallId.keys()].sort()).toEqual([
      'shot-home',
      'shot-t1-stable',
      'shot-t2-mobile',
    ]);
    expect(corr.ambiguousScreenshotCallIds).toEqual(['shot-t1-drift']);
    expect(corr.unboundScreenshotCallIds).toEqual([
      'shot-after-wait-unbound',
      'shot-after-err-unbound',
    ]);

    // Approvals snapshot without a same-epoch screenshot MUST have screenshotCallId === null
    const apprPage = corr.observedPages.find((p) => p.snapshotCallId === 'snap-appr-no-shot');
    expect(apprPage).toBeDefined();
    expect(apprPage?.pageKey).toBe('#/approvals?tab=history');
    expect(apprPage?.screenshotCallId).toBeNull();
    expect(apprPage?.screenshotPath).toBeNull();
    expect(apprPage?.bindingConfidence).toBe('unbound');

    // Task 1 vs Task 2 have distinct concrete pageKeys and viewports
    expect(corr.boundScreenshotsByCallId.get('shot-t1-stable')?.pageKey).toBe(
      `#/tasks/${taskUuid1}`,
    );
    expect(corr.boundScreenshotsByCallId.get('shot-t1-stable')?.viewport).toBe('1440x900');
    expect(corr.boundScreenshotsByCallId.get('shot-t2-mobile')?.pageKey).toBe(
      `#/tasks/${taskUuid2}`,
    );
    expect(corr.boundScreenshotsByCallId.get('shot-t2-mobile')?.viewport).toBe('390x844');

    // Valid finding matching Task 2 mobile screenshot + all 7 fields passes
    const validT2 = parseAndValidateLiveQaOutput({
      verifiedArtifactText: JSON.stringify({
        findings: [
          {
            id: 'LIVE-T2-MOBILE',
            page: `Task Detail (#/tasks/${taskUuid2})`,
            viewport: '390x844',
            criterion: '响应式移动端防裁切',
            severity: 'P2',
            summary: '移动端任务详情头部操作按钮轻微换行拥挤。',
            userAction: '将视口调整为 390x844 并打开任务详情页',
            expectedBehavior: '顶部操作按钮保持清晰间距与可点击热区',
            actualBehavior: '按钮在窄屏下贴近容器右边界',
            evidenceCallIds: ['snap-t2-mobile', 'shot-t2-mobile'],
            screenshotCallId: 'shot-t2-mobile',
          },
        ],
      }),
      recordedCalls,
      savedScreenshots,
      requireBracketedScreenshots: true,
    });
    expect(validT2).toHaveLength(1);

    const baseValidFinding = {
      id: 'LIVE-TEST',
      page: `#/tasks/${taskUuid1}`,
      viewport: '1440x900',
      criterion: 'Clarity',
      severity: 'P1',
      summary: 'Test summary',
      userAction: 'Open task detail',
      expectedBehavior: 'Clear progress timeline',
      actualBehavior: 'Ambiguous timeline label',
      evidenceCallIds: ['snap-t1-pre', 'shot-t1-stable'],
      screenshotCallId: 'shot-t1-stable',
    };

    // Reject missing userAction / expectedBehavior / actualBehavior
    for (const missingField of ['userAction', 'expectedBehavior', 'actualBehavior'] as const) {
      const broken = { ...baseValidFinding, [missingField]: '   ' };
      expect(() =>
        parseAndValidateLiveQaOutput({
          verifiedArtifactText: JSON.stringify({ findings: [broken] }),
          recordedCalls,
          savedScreenshots,
          requireBracketedScreenshots: true,
        }),
      ).toThrow(new RegExp(missingField, 'i'));
    }

    // Reject cross-task borrowing (claiming taskUuid2 while citing taskUuid1 screenshot)
    expect(() =>
      parseAndValidateLiveQaOutput({
        verifiedArtifactText: JSON.stringify({
          findings: [{ ...baseValidFinding, page: `#/tasks/${taskUuid2}` }],
        }),
        recordedCalls,
        savedScreenshots,
        requireBracketedScreenshots: true,
      }),
    ).toThrow(/cross-page\/cross-task/i);

    // Reject cross-page borrowing (claiming #/home while citing taskUuid1 screenshot)
    expect(() =>
      parseAndValidateLiveQaOutput({
        verifiedArtifactText: JSON.stringify({
          findings: [{ ...baseValidFinding, page: '#/home' }],
        }),
        recordedCalls,
        savedScreenshots,
        requireBracketedScreenshots: true,
      }),
    ).toThrow(/cross-page\/cross-task/i);

    // Reject cross-viewport borrowing (claiming 1440x900 while citing 390x844 mobile screenshot)
    expect(() =>
      parseAndValidateLiveQaOutput({
        verifiedArtifactText: JSON.stringify({
          findings: [
            {
              ...baseValidFinding,
              page: `#/tasks/${taskUuid2}`,
              viewport: '1440x900',
              evidenceCallIds: ['snap-t2-mobile', 'shot-t2-mobile'],
              screenshotCallId: 'shot-t2-mobile',
            },
          ],
        }),
        recordedCalls,
        savedScreenshots,
        requireBracketedScreenshots: true,
      }),
    ).toThrow(/viewport/i);

    // Reject drifted/ambiguous screenshot citation
    expect(() =>
      parseAndValidateLiveQaOutput({
        verifiedArtifactText: JSON.stringify({
          findings: [
            {
              ...baseValidFinding,
              evidenceCallIds: ['snap-t1-drift', 'shot-t1-drift'],
              screenshotCallId: 'shot-t1-drift',
            },
          ],
        }),
        recordedCalls,
        savedScreenshots,
        requireBracketedScreenshots: true,
      }),
    ).toThrow(/ambiguous\/drifted/i);

    // Reject unbound post-wait screenshot citation
    expect(() =>
      parseAndValidateLiveQaOutput({
        verifiedArtifactText: JSON.stringify({
          findings: [
            {
              ...baseValidFinding,
              evidenceCallIds: ['shot-after-wait-unbound'],
              screenshotCallId: 'shot-after-wait-unbound',
            },
          ],
        }),
        recordedCalls,
        savedScreenshots,
        requireBracketedScreenshots: true,
      }),
    ).toThrow(/unbound/i);

    // Prepare model request includes Verified Screenshot Observation Ledger and metadata
    const pngBytes = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00]);
    const prepareWithLedger = createLiveVisionPrepareModelRequest({
      getPendingScreenshots: () => [
        {
          callId: 'shot-t2-mobile',
          mimeType: 'image/png',
          bytes: pngBytes,
          pageKey: `#/tasks/${taskUuid2}`,
          hashRoute: `#/tasks/${taskUuid2}`,
          viewport: '390x844',
        },
      ],
      getObservationLedger: () =>
        `- screenshotCallId="shot-t2-mobile" | page="#/tasks/${taskUuid2}" | viewport="390x844"`,
    });
    const preparedWithLedger = prepareWithLedger({
      requestId: 'req-ledger-1',
      modelId: 'codex/gpt-6.2-sol',
      messages: [{ role: 'user', content: 'Inspect' }],
      requestedTokens: 100,
      maxOutputTokens: 128,
    });
    const firstPart = preparedWithLedger.messages[1]?.contentParts?.[0];
    expect(firstPart?.type).toBe('text');
    if (firstPart?.type === 'text') {
      expect(firstPart.text).toContain('Verified Screenshot Observation Ledger');
      expect(firstPart.text).toContain(`#/tasks/${taskUuid2}`);
      expect(firstPart.text).toContain('390x844');
    }
  });

  it('parses router-faithful page identity across all 16 named routes plus query tabs, task IDs, and thread IDs', () => {
    expect(ALL_NAMED_QA_ROUTES).toHaveLength(16);

    const cases: readonly {
      readonly url: string;
      readonly expectedRouteId: ObservedQaRouteId;
      readonly expectedPageKey: string;
    }[] = [
      { url: 'http://127.0.0.1:45678/#/home', expectedRouteId: 'home', expectedPageKey: '#/home' },
      {
        url: 'http://127.0.0.1:45678/#/conversations',
        expectedRouteId: 'conversations',
        expectedPageKey: '#/conversations',
      },
      {
        url: 'http://127.0.0.1:45678/#/conversations/thread-abc',
        expectedRouteId: 'conversation-thread',
        expectedPageKey: '#/conversations/thread-abc',
      },
      {
        url: 'http://127.0.0.1:45678/#/conversations?threadId=thread-xyz',
        expectedRouteId: 'conversation-thread',
        expectedPageKey: '#/conversations/thread-xyz',
      },
      {
        url: 'http://127.0.0.1:45678/#/tasks?filter=failed',
        expectedRouteId: 'tasks',
        expectedPageKey: '#/tasks?filter=failed',
      },
      {
        url: 'http://127.0.0.1:45678/#/tasks/11111111-1111-4111-8111-111111111111',
        expectedRouteId: 'task-detail',
        expectedPageKey: '#/tasks/11111111-1111-4111-8111-111111111111',
      },
      {
        url: 'http://127.0.0.1:45678/#/approvals?tab=history',
        expectedRouteId: 'approvals',
        expectedPageKey: '#/approvals?tab=history',
      },
      {
        url: 'http://127.0.0.1:45678/#/deliverables?taskId=task-99',
        expectedRouteId: 'deliverables',
        expectedPageKey: '#/deliverables?taskId=task-99',
      },
      {
        url: 'http://127.0.0.1:45678/#/settings',
        expectedRouteId: 'settings',
        expectedPageKey: '#/settings',
      },
      {
        url: 'http://127.0.0.1:45678/#/ops/agents?subTab=hr',
        expectedRouteId: 'ops-agents',
        expectedPageKey: '#/ops/agents?subTab=hr',
      },
      {
        url: 'http://127.0.0.1:45678/#/ops/capabilities',
        expectedRouteId: 'ops-capabilities',
        expectedPageKey: '#/ops/capabilities',
      },
      {
        url: 'http://127.0.0.1:45678/#/ops/models',
        expectedRouteId: 'ops-models',
        expectedPageKey: '#/ops/models',
      },
      {
        url: 'http://127.0.0.1:45678/#/ops/memory',
        expectedRouteId: 'ops-memory',
        expectedPageKey: '#/ops/memory',
      },
      {
        url: 'http://127.0.0.1:45678/#/ops/execution',
        expectedRouteId: 'ops-execution',
        expectedPageKey: '#/ops/execution',
      },
      {
        url: 'http://127.0.0.1:45678/#/ops/governance',
        expectedRouteId: 'ops-governance',
        expectedPageKey: '#/ops/governance',
      },
      {
        url: 'http://127.0.0.1:45678/#/ops/evolution',
        expectedRouteId: 'ops-evolution',
        expectedPageKey: '#/ops/evolution',
      },
      {
        url: 'http://127.0.0.1:45678/#/ops/system',
        expectedRouteId: 'ops-system',
        expectedPageKey: '#/ops/system',
      },
    ];

    const seenIds = new Set<ObservedQaRouteId>();
    for (const c of cases) {
      const parsed = parseRouterFaithfulPageIdentity(c.url);
      expect(parsed.routeId).toBe(c.expectedRouteId);
      expect(parsed.pageKey).toBe(c.expectedPageKey);
      seenIds.add(parsed.routeId!);
    }
    expect(seenIds.size).toBe(16);

    // Distinct task IDs produce distinct pageKeys
    const idA = parseRouterFaithfulPageIdentity('http://127.0.0.1:45678/#/tasks/uuid-a');
    const idB = parseRouterFaithfulPageIdentity('http://127.0.0.1:45678/#/tasks/uuid-b');
    expect(idA.pageKey).not.toBe(idB.pageKey);

    // CLI argument parsing
    const cliAll = parseAiBrowserQaCliArgs([
      '--live',
      '--goal=all',
      '--output-dir=test-results/custom-qa',
      '--model=codex/gpt-6.2-sol',
      '--max-budget-micro-usd=1500000',
    ]);
    expect(cliAll.live).toBe(true);
    expect(cliAll.goals).toEqual(ALL_AI_QA_GOAL_IDS);
    expect(cliAll.modelId).toBe('codex/gpt-6.2-sol');
    expect(cliAll.maxBudgetMicroUsd).toBe(1_500_000n);

    const cliSubset = parseAiBrowserQaCliArgs(['--goal=A,C,G']);
    expect(cliSubset.goals).toEqual(['A', 'C', 'G']);
  });

  it('enforces invocation-wide aggregate spend controls, halts fail-closed on exhaustion/unresolved billing, and requires 16/16 route coverage for --goal=all PASSED', async () => {
    const outDirPass = await mkdtemp(join(tmpdir(), 'opc-qa-suite-pass-'));
    const outDirMissingRoute = await mkdtemp(join(tmpdir(), 'opc-qa-suite-missing-'));
    const outDirExhaust = await mkdtemp(join(tmpdir(), 'opc-qa-suite-exhaust-'));
    const outDirUnresolved = await mkdtemp(join(tmpdir(), 'opc-qa-suite-unresolved-'));

    const makeFakeResult = (params: {
      readonly goalId: (typeof ALL_AI_QA_GOAL_IDS)[number];
      readonly routes: readonly ObservedQaRouteId[];
      readonly spendMicroUsd: string;
      readonly billingUnresolved?: boolean;
      readonly passed?: boolean;
    }): AiBrowserQaRunResult => ({
      mode: 'live-multimodal',
      modelId: 'codex/gpt-6.2-sol',
      goalId: params.goalId,
      goalPrompt: `Goal ${params.goalId}`,
      harnessStatus: 'SUBMITTED_FOR_VERIFICATION',
      stepResultId: 'sr-1',
      artifactId: 'art-1',
      storageRef: 'art/1',
      contentHash: 'hash',
      verifiedArtifactBytes: 100,
      visitedPages: params.routes.map((r) => `#/${r}`),
      observedPages: params.routes.map((routeId, idx) => ({
        routeId,
        pageKey: `#/${routeId}`,
        viewport: '1440x900',
        bindingConfidence: 'bracketed' as const,
        url: `http://127.0.0.1:45678/#/${routeId}`,
        hashRoute: `#/${routeId}`,
        title: 'OPC OS',
        snapshotCallId: `snap-${params.goalId}-${idx}`,
        screenshotCallId: `shot-${params.goalId}-${idx}`,
        screenshotPath: `/tmp/shot-${params.goalId}-${idx}.png`,
        expectedRoute: `#/${routeId}`,
        routeMatched: true,
        contentVerified: true,
        matchedLandmark: 'heading "ok"',
      })),
      toolCalls: [],
      savedScreenshots: [],
      findings: [],
      goalVerification: {
        passed: params.passed !== false,
        checks: [{ name: 'mock', passed: params.passed !== false, detail: 'ok' }],
        failureReasons: params.passed === false ? ['mock failed'] : [],
      },
      spendMicroUsd: params.spendMicroUsd,
      billingUnresolved: params.billingUnresolved === true,
      spendCapExceeded: false,
      proxyStats: { allowedCount: 5, deniedCount: 0 },
      tokenLeaked: false,
    });

    const fullRouteSplit: Readonly<Record<CoreAiQaGoalId, readonly ObservedQaRouteId[]>> = {
      A: ['home', 'conversations', 'conversation-thread', 'tasks', 'task-detail', 'deliverables', 'settings'],
      B: ['home', 'approvals'],
      C: ['approvals', 'ops-governance'],
      D: ['ops-agents', 'ops-execution', 'ops-models', 'ops-memory'],
      E: ['tasks', 'ops-system'],
      F: ['ops-capabilities', 'ops-evolution'],
      G: ['task-detail', 'conversation-thread'],
    };

    try {
      // 1. Full 7/7 core goals + 16/16 routes within invocation budget -> PASSED + decreasing remaining budget passed to each goal
      const observedBudgetsPassed: bigint[] = [];
      const passSuite = await runAiBrowserQaSuite({
        outputDir: outDirPass,
        goals: CORE_AI_QA_GOAL_IDS,
        liveVision: true,
        maxBudgetMicroUsd: 700_000n,
        runSingleSession: async (opts) => {
          observedBudgetsPassed.push(opts.maxBudgetMicroUsd ?? 0n);
          return makeFakeResult({
            goalId: opts.goalId!,
            routes: fullRouteSplit[opts.goalId as CoreAiQaGoalId],
            spendMicroUsd: '50000',
          });
        },
      });
      expect(passSuite.suiteStatus).toBe('PASSED');
      expect(passSuite.totalSpendMicroUsd).toBe('350000');
      expect(passSuite.remainingBudgetMicroUsd).toBe('350000');
      expect(passSuite.routeCoverage.totalNamedRoutes).toBe(16);
      expect(passSuite.routeCoverage.coveredRoutes).toHaveLength(16);
      expect(passSuite.routeCoverage.missingRoutes).toEqual([]);
      expect(observedBudgetsPassed).toEqual([
        700_000n,
        650_000n,
        600_000n,
        550_000n,
        500_000n,
        450_000n,
        400_000n,
      ]);
      expect(existsSync(join(outDirPass, 'ai-ux-suite-summary.json'))).toBe(true);
      expect(existsSync(join(outDirPass, 'ai-ux-suite-summary.md'))).toBe(true);
      const summaryMd = await readFile(join(outDirPass, 'ai-ux-suite-summary.md'), 'utf8');
      expect(summaryMd).toContain('16/16');

      // 2. 7/7 core goals pass individually, but 1 route ('ops-system') is missing -> --goal=core MUST be FAILED
      const missingSuite = await runAiBrowserQaSuite({
        outputDir: outDirMissingRoute,
        goals: CORE_AI_QA_GOAL_IDS,
        liveVision: true,
        maxBudgetMicroUsd: 700_000n,
        runSingleSession: async (opts) =>
          makeFakeResult({
            goalId: opts.goalId!,
            routes: fullRouteSplit[opts.goalId as CoreAiQaGoalId].filter((r) => r !== 'ops-system'),
            spendMicroUsd: '20000',
          }),
      });
      expect(missingSuite.suiteStatus).toBe('FAILED');
      expect(missingSuite.routeCoverage.coveredRoutes).toHaveLength(15);
      expect(missingSuite.routeCoverage.missingRoutes).toEqual(['ops-system']);

      // 3. Invocation budget exhausts after Goal B -> Goal C..D MUST be skipped (0 dispatches) and suite INCOMPLETE_BUDGET_EXHAUSTED (F-009)
      const dispatchedBeforeExhaust: string[] = [];
      const exhaustSuite = await runAiBrowserQaSuite({
        outputDir: outDirExhaust,
        goals: ['A', 'B', 'C', 'D'],
        liveVision: true,
        maxBudgetMicroUsd: 100_000n,
        runSingleSession: async (opts) => {
          dispatchedBeforeExhaust.push(opts.goalId!);
          return makeFakeResult({
            goalId: opts.goalId!,
            routes: ['home'],
            spendMicroUsd: '50000',
          });
        },
      });
      expect(dispatchedBeforeExhaust).toEqual(['A', 'B']);
      expect(exhaustSuite.suiteStatus).toBe('INCOMPLETE_BUDGET_EXHAUSTED');
      expect(exhaustSuite.remainingBudgetMicroUsd).toBe('0');
      expect(exhaustSuite.haltedReason).toMatch(/exhausted/i);
      expect(exhaustSuite.goalOutcomes.map((g) => g.status)).toEqual([
        'passed',
        'passed',
        'skipped',
        'skipped',
      ]);

      // 4. Unresolved billing on Goal A halts suite fail-closed immediately (Goal B skipped) with FAILED_BILLING_UNRESOLVED (F-009)
      const dispatchedUnresolved: string[] = [];
      const unresolvedSuite = await runAiBrowserQaSuite({
        outputDir: outDirUnresolved,
        goals: ['A', 'B'],
        liveVision: true,
        maxBudgetMicroUsd: 500_000n,
        runSingleSession: async (opts) => {
          dispatchedUnresolved.push(opts.goalId!);
          return makeFakeResult({
            goalId: opts.goalId!,
            routes: ['home'],
            spendMicroUsd: '10000',
            billingUnresolved: true,
          });
        },
      });
      expect(dispatchedUnresolved).toEqual(['A']);
      expect(unresolvedSuite.suiteStatus).toBe('FAILED_BILLING_UNRESOLVED');
      expect(unresolvedSuite.haltedReason).toMatch(/unresolved provider billing/i);
      expect(unresolvedSuite.goalOutcomes.map((g) => g.status)).toEqual(['failed', 'skipped']);
    } finally {
      await rm(outDirPass, { recursive: true, force: true }).catch(() => undefined);
      await rm(outDirMissingRoute, { recursive: true, force: true }).catch(() => undefined);
      await rm(outDirExhaust, { recursive: true, force: true }).catch(() => undefined);
      await rm(outDirUnresolved, { recursive: true, force: true }).catch(() => undefined);
    }
  });

  it('enforces fixture-wide QA MCP isolation policy (reserving qa_browser, denying raw stdio/playwright preset, scoping Goal F loopback HTTP MCP)', async () => {
    const loopbackMcp = await startEphemeralLoopbackMcpServer('qa_test_mcp');
    const cid = companyId(randomUUID());
    const pid = principalId(randomUUID());

    const fakePool = {
      query: async (sql: string) => {
        if (sql.includes('FROM opc.api_token')) {
          return {
            rows: [{ company_id: cid, principal_id: pid, kind: 'human' }],
          };
        }
        if (sql.includes('FROM opc.company')) {
          return { rows: [{ status: 'ACTIVE' }] };
        }
        if (sql.includes('to_regclass')) {
          return { rows: [{ exists: null }] };
        }
        return { rows: [] };
      },
      connect: async () => ({
        query: async (sql: string) => {
          if (sql.includes('opc.company_guard')) {
            const nowIso = new Date().toISOString();
            return {
              rows: [
                {
                  company_id: cid,
                  stopped: false,
                  stop_epoch: 1,
                  recovery_epoch: 1,
                  requires_dr_rearm: false,
                  dr_required_recovery_epoch: null,
                  fenced_source_permanently: false,
                  dr_handover_target_id: null,
                  dr_handover_completed: false,
                  event_seq: '1',
                  updated_at: nowIso,
                  db_now: nowIso,
                },
              ],
            };
          }
          if (sql.includes('FROM opc.company')) {
            return { rows: [{ status: 'ACTIVE' }] };
          }
          if (sql.includes('to_regclass')) {
            return { rows: [{ exists: null }] };
          }
          return { rows: [] };
        },
        release: () => undefined,
      }),
    } as unknown as Parameters<typeof createOpcServer>[0]['pool'];

    const fakeBus = {
      execute: async (input: {
        readonly handler: (tx: unknown) => Promise<{ readonly result: unknown }>;
      }) => {
        const out = await input.handler({
          companyId: cid,
          actor: { principalId: pid, kind: 'human' },
          guard: { stopEpoch: 1, recoveryEpoch: 1, stopped: false },
          client: {
            query: async (sql: string) => {
              if (sql.includes('FROM opc.company')) {
                return { rows: [{ status: 'ACTIVE' }] };
              }
              return { rows: [] };
            },
          },
          recordPostRollbackDeniedAudit: () => undefined,
        });
        return { replayed: false, auditId: randomUUID(), result: out.result };
      },
      recordDeniedAudit: async () => undefined,
    } as unknown as CommandBus;

    const mcpGateway = new ManagedMcpGateway();
    const scopedFetch = createScopedExternalMcpFetchFn(loopbackMcp.url);
    const externalMcpManager = new ExternalMcpManager({
      mcpGateway,
      fetchFn: scopedFetch,
    });

    const app = createOpcServer({
      pool: fakePool,
      bus: fakeBus,
      mcpGateway,
      externalMcpManager,
      trustedRawStdioCompanyId: cid, // Even if raw stdio were trusted, QA policy MUST deny it!
      qaMcpIsolationPolicy: buildQaMcpIsolationPolicy({
        qaServerId: 'qa_browser',
        allowedHttpOrigins: [loopbackMcp.origin],
      }),
    });

    const authHeaders = { authorization: 'Bearer test-human-token' };

    try {
      // 1. Reserved serverId 'qa_browser' is blocked on connect, disconnect, DELETE, reconnect, and open-login
      const connectReserved = await app.inject({
        method: 'POST',
        url: '/api/mcp/servers',
        headers: authHeaders,
        payload: { transport: 'http', serverId: 'qa_browser', url: loopbackMcp.url },
      });
      expect(connectReserved.statusCode).toBe(403);

      const deleteReserved = await app.inject({
        method: 'DELETE',
        url: '/api/mcp/servers/qa_browser',
        headers: authHeaders,
      });
      expect(deleteReserved.statusCode).toBe(403);

      const reconnectReserved = await app.inject({
        method: 'POST',
        url: '/api/mcp/servers/qa_browser/reconnect',
        headers: authHeaders,
        payload: {},
      });
      expect(reconnectReserved.statusCode).toBe(403);

      const openLoginReserved = await app.inject({
        method: 'POST',
        url: '/api/mcp/servers/qa_browser/open-login',
        headers: authHeaders,
        payload: { url: 'http://127.0.0.1:45678/' },
      });
      expect(openLoginReserved.statusCode).toBe(403);

      // 2. Raw stdio & playwright-browser preset are denied even when trustedRawStdioCompanyId matches
      const rawStdioRes = await app.inject({
        method: 'POST',
        url: '/api/mcp/servers',
        headers: authHeaders,
        payload: { transport: 'stdio', serverId: 'evil_stdio', command: 'node', args: ['-v'] },
      });
      expect(rawStdioRes.statusCode).toBe(403);

      const presetRes = await app.inject({
        method: 'POST',
        url: '/api/mcp/servers',
        headers: authHeaders,
        payload: { preset: 'playwright-browser', serverId: 'second_browser' },
      });
      expect(presetRes.statusCode).toBe(403);

      // 3. Disallowed HTTP origin is denied
      const disallowedOriginRes = await app.inject({
        method: 'POST',
        url: '/api/mcp/servers',
        headers: authHeaders,
        payload: {
          transport: 'http',
          serverId: 'external_evil',
          url: 'http://127.0.0.1:9/mcp',
        },
      });
      expect(disallowedOriginRes.statusCode).toBe(403);

      // 4. Goal F ephemeral loopback HTTP MCP server connects cleanly and discovers both tools
      const allowedConnect = await app.inject({
        method: 'POST',
        url: '/api/mcp/servers',
        headers: authHeaders,
        payload: {
          transport: 'http',
          serverId: 'qa_test_mcp',
          url: loopbackMcp.url,
        },
      });
      expect(allowedConnect.statusCode).toBe(201);
      const connectedBody = allowedConnect.json() as {
        readonly server: {
          readonly serverId: string;
          readonly status: string;
          readonly toolCount: number;
          readonly tools: readonly { readonly name: string }[];
        };
      };
      expect(connectedBody.server.serverId).toBe('qa_test_mcp');
      expect(connectedBody.server.status).toBe('connected');
      expect(connectedBody.server.toolCount).toBe(2);
      expect(connectedBody.server.tools.map((t) => t.name)).toEqual([
        'mcp.qa_test_mcp.qa_health_ping',
        'mcp.qa_test_mcp.qa_list_sample_metrics',
      ]);
      expect(loopbackMcp.getStats()).toMatchObject({
        initializeCount: 1,
        toolsListCount: 1,
      });

      // 5. Scoped fetch blocks other paths on same origin AND blocks everything when null (Goals A-E, G)
      await expect(scopedFetch(`${loopbackMcp.origin}/other-path`)).rejects.toMatchObject({
        name: 'OpcError',
        code: 'FORBIDDEN',
      });
      const denyAllFetch = createScopedExternalMcpFetchFn(null);
      await expect(denyAllFetch(loopbackMcp.url)).rejects.toMatchObject({
        name: 'OpcError',
        code: 'FORBIDDEN',
      });
    } finally {
      await app.close();
      await externalMcpManager.closeAll().catch(() => undefined);
      await loopbackMcp.close();
    }
  });

  it('strips host-write filename from RecordingMcpGateway schemas and rejects filename args with FORBIDDEN before strict additionalProperties: false schema validation (Section VI, F-008)', async () => {
    const qaServerId = 'qa_browser';
    const fixtureOrigin = 'http://127.0.0.1:41234';
    const delegateCalls: McpToolCallRequest[] = [];

    const strictTools = buildCanonicalFakeTools(qaServerId).map((tool) => {
      if (
        tool.name === `mcp.${qaServerId}.browser_take_screenshot` ||
        tool.name === `mcp.${qaServerId}.browser_snapshot`
      ) {
        return {
          ...tool,
          inputSchema: {
            ...tool.inputSchema,
            additionalProperties: false,
          },
        };
      }
      return tool;
    });

    const delegate: McpGatewayPort = {
      listTools: async () => strictTools,
      callTool: async (req) => {
        delegateCalls.push(req);
        return {
          callId: req.callId,
          toolName: req.toolName,
          output: { text: 'ok', isError: false, contentCount: 1 },
          isError: false,
          durationMs: 1,
          costMicroUsd: nonNegativeMicroUsd(0n),
        };
      },
    };

    const recorder = new RecordingMcpGateway({
      delegate,
      qaServerId,
      fixtureOrigin,
    });

    const listed = await recorder.listTools();
    const shotTool = listed.find((t) => t.name === `mcp.${qaServerId}.browser_take_screenshot`);
    const snapTool = listed.find((t) => t.name === `mcp.${qaServerId}.browser_snapshot`);
    const shotProps = (shotTool?.inputSchema?.properties ?? {}) as Record<string, unknown>;
    const snapProps = (snapTool?.inputSchema?.properties ?? {}) as Record<string, unknown>;
    expect(shotProps).not.toHaveProperty('filename');
    expect(snapProps).not.toHaveProperty('filename');
    expect(shotTool?.inputSchema?.['additionalProperties']).toBe(false);
    expect(snapTool?.inputSchema?.['additionalProperties']).toBe(false);

    // Passing filename under strict additionalProperties: false MUST fail with FORBIDDEN (NOT VALIDATION_ERROR)
    let caughtShot: unknown;
    try {
      await recorder.callTool({
        callId: 'call-shot-filename-denied',
        toolName: `mcp.${qaServerId}.browser_take_screenshot`,
        arguments: { type: 'png', filename: 'escape.png' },
      });
    } catch (err) {
      caughtShot = err;
    }
    expect(caughtShot).toMatchObject({ name: 'OpcError', code: 'FORBIDDEN' });

    let caughtSnap: unknown;
    try {
      await recorder.callTool({
        callId: 'call-snap-filename-denied',
        toolName: `mcp.${qaServerId}.browser_snapshot`,
        arguments: { filename: 'escape.md' },
      });
    } catch (err) {
      caughtSnap = err;
    }
    expect(caughtSnap).toMatchObject({ name: 'OpcError', code: 'FORBIDDEN' });

    // Other unknown properties under additionalProperties: false still fail with VALIDATION_ERROR
    await expect(
      recorder.callTool({
        callId: 'call-shot-unknown-prop',
        toolName: `mcp.${qaServerId}.browser_take_screenshot`,
        arguments: { type: 'png', unexpectedProp: true },
      }),
    ).rejects.toMatchObject({ name: 'OpcError', code: 'VALIDATION_ERROR' });

    expect(delegateCalls).toHaveLength(0);
    const records = recorder.getRecords();
    expect(records).toHaveLength(3);
    expect(records.every((r) => r.rejectedByPolicy)).toBe(true);
  });

  // -------------------------------------------------------------------------
  // CrossVerify Part B Regression Suite (F-001 through F-009)
  // -------------------------------------------------------------------------

  it('enforces suiteStatus precedence (FAILED_BILLING_UNRESOLVED over INCOMPLETE_BUDGET_EXHAUSTED) and single-goal vs multi-goal default budget caps (F-009)', async () => {
    expect(DEFAULT_SINGLE_GOAL_MAX_BUDGET_MICRO_USD).toBe(500_000n);
    expect(DEFAULT_MULTI_GOAL_MAX_BUDGET_MICRO_USD).toBe(2_000_000n);

    const cliDefault = parseAiBrowserQaCliArgs(['--live', '--goal=A']);
    expect(cliDefault.maxBudgetMicroUsd).toBeUndefined();
    const cliOverride = parseAiBrowserQaCliArgs(['--live', '--goal=A', '--max-budget-micro-usd=750000']);
    expect(cliOverride.maxBudgetMicroUsd).toBe(750_000n);

    const outDirSingle = await mkdtemp(join(tmpdir(), 'opc-qa-f009-single-'));
    const outDirMulti = await mkdtemp(join(tmpdir(), 'opc-qa-f009-multi-'));
    const outDirOverride = await mkdtemp(join(tmpdir(), 'opc-qa-f009-override-'));
    const outDirPrecedence = await mkdtemp(join(tmpdir(), 'opc-qa-f009-precedence-'));
    const savedEnvBudget = process.env['OPC_AI_QA_MAX_BUDGET_MICRO_USD'];
    delete process.env['OPC_AI_QA_MAX_BUDGET_MICRO_USD'];

    const makeSimpleResult = (params: {
      readonly goalId: (typeof ALL_AI_QA_GOAL_IDS)[number];
      readonly spendMicroUsd: string;
      readonly billingUnresolved?: boolean;
      readonly spendCapExceeded?: boolean;
    }): AiBrowserQaRunResult => ({
      mode: 'live-multimodal',
      modelId: 'codex/gpt-6.2-sol',
      goalId: params.goalId,
      goalPrompt: `Goal ${params.goalId}`,
      harnessStatus: 'SUBMITTED_FOR_VERIFICATION',
      stepResultId: 'sr-f009',
      artifactId: 'art-f009',
      storageRef: 'art/f009',
      contentHash: 'hash',
      verifiedArtifactBytes: 64,
      visitedPages: ['#/home'],
      observedPages: [],
      toolCalls: [],
      savedScreenshots: [],
      findings: [],
      goalVerification: {
        passed: true,
        checks: [{ name: 'mock', passed: true, detail: 'ok' }],
        failureReasons: [],
      },
      spendMicroUsd: params.spendMicroUsd,
      billingUnresolved: params.billingUnresolved === true,
      spendCapExceeded: params.spendCapExceeded === true,
      proxyStats: { allowedCount: 1, deniedCount: 0 },
      tokenLeaked: false,
    });

    try {
      // Single-goal default cap: 500_000n ($0.50)
      const singleBudgets: bigint[] = [];
      const singleSuite = await runAiBrowserQaSuite({
        outputDir: outDirSingle,
        goals: ['A'],
        liveVision: true,
        runSingleSession: async (opts) => {
          singleBudgets.push(opts.maxBudgetMicroUsd ?? -1n);
          return makeSimpleResult({ goalId: opts.goalId!, spendMicroUsd: '100000' });
        },
      });
      expect(singleBudgets).toEqual([500_000n]);
      expect(singleSuite.invocationMaxBudgetMicroUsd).toBe('500000');
      expect(singleSuite.remainingBudgetMicroUsd).toBe('400000');
      expect(singleSuite.suiteStatus).toBe('PASSED');

      // Multi-goal default cap: 2_000_000n ($2.00)
      const multiBudgets: bigint[] = [];
      const multiSuite = await runAiBrowserQaSuite({
        outputDir: outDirMulti,
        goals: ['A', 'B'],
        liveVision: true,
        runSingleSession: async (opts) => {
          multiBudgets.push(opts.maxBudgetMicroUsd ?? -1n);
          return makeSimpleResult({ goalId: opts.goalId!, spendMicroUsd: '300000' });
        },
      });
      expect(multiBudgets).toEqual([2_000_000n, 1_700_000n]);
      expect(multiSuite.invocationMaxBudgetMicroUsd).toBe('2000000');
      expect(multiSuite.remainingBudgetMicroUsd).toBe('1400000');
      expect(multiSuite.suiteStatus).toBe('PASSED');

      // Explicit override takes precedence over defaults
      const overrideBudgets: bigint[] = [];
      const overrideSuite = await runAiBrowserQaSuite({
        outputDir: outDirOverride,
        goals: ['A', 'B'],
        liveVision: true,
        maxBudgetMicroUsd: 350_000n,
        runSingleSession: async (opts) => {
          overrideBudgets.push(opts.maxBudgetMicroUsd ?? -1n);
          return makeSimpleResult({ goalId: opts.goalId!, spendMicroUsd: '50000' });
        },
      });
      expect(overrideBudgets).toEqual([350_000n, 300_000n]);
      expect(overrideSuite.invocationMaxBudgetMicroUsd).toBe('350000');

      // Precedence: FAILED_BILLING_UNRESOLVED MUST win when BOTH billingUnresolved AND budgetExhausted occur
      const dispatchedBoth: string[] = [];
      const bothSuite = await runAiBrowserQaSuite({
        outputDir: outDirPrecedence,
        goals: ['A', 'B'],
        liveVision: true,
        maxBudgetMicroUsd: 100_000n,
        runSingleSession: async (opts) => {
          dispatchedBoth.push(opts.goalId!);
          return makeSimpleResult({
            goalId: opts.goalId!,
            spendMicroUsd: '120000',
            billingUnresolved: true,
            spendCapExceeded: true,
          });
        },
      });
      expect(dispatchedBoth).toEqual(['A']);
      expect(bothSuite.remainingBudgetMicroUsd).toBe('0');
      expect(bothSuite.suiteStatus).toBe('FAILED_BILLING_UNRESOLVED');
      expect(bothSuite.goalOutcomes.map((g) => g.status)).toEqual(['failed', 'skipped']);
    } finally {
      if (savedEnvBudget !== undefined) {
        process.env['OPC_AI_QA_MAX_BUDGET_MICRO_USD'] = savedEnvBudget;
      } else {
        delete process.env['OPC_AI_QA_MAX_BUDGET_MICRO_USD'];
      }
      await rm(outDirSingle, { recursive: true, force: true }).catch(() => undefined);
      await rm(outDirMulti, { recursive: true, force: true }).catch(() => undefined);
      await rm(outDirOverride, { recursive: true, force: true }).catch(() => undefined);
      await rm(outDirPrecedence, { recursive: true, force: true }).catch(() => undefined);
    }
  });

  it('propagates settled spend and unresolved billing from failed paid goals (OpcError and non-OpcError causes) and debits spend exactly once in runAiBrowserQaSuite (F-001)', async () => {
    // 1. wrapAiBrowserQaSessionError + extractAiBrowserQaSessionAccounting with OpcError cause
    const originalOpcErr = new OpcError('VALIDATION_ERROR', 'post-settlement trace write failed', {
      artifact: 'ai-browser-qa-trace.json',
    });
    const wrappedOpc = wrapAiBrowserQaSessionError(originalOpcErr, {
      settledSpendMicroUsd: '1400000',
      billingUnresolved: false,
      spendCapExceeded: false,
    });
    expect(wrappedOpc).toBeInstanceOf(OpcError);
    expect(wrappedOpc.code).toBe('VALIDATION_ERROR');
    expect(wrappedOpc.cause).toBe(originalOpcErr);
    expect(wrappedOpc.details?.['artifact']).toBe('ai-browser-qa-trace.json');
    expect(extractAiBrowserQaSessionAccounting(wrappedOpc)).toEqual({
      settledSpendMicroUsd: '1400000',
      billingUnresolved: false,
      spendCapExceeded: false,
    });

    // 2. wrapAiBrowserQaSessionError + extractAiBrowserQaSessionAccounting with non-OpcError cause
    const transportErr = new Error('ECONNRESET transport error');
    const wrappedTransportResolved = wrapAiBrowserQaSessionError(transportErr, {
      settledSpendMicroUsd: '350000',
      billingUnresolved: false,
      spendCapExceeded: false,
    });
    expect(wrappedTransportResolved).toBeInstanceOf(OpcError);
    expect(wrappedTransportResolved.code).toBe('UNKNOWN_EXTERNAL_EFFECT');
    expect(wrappedTransportResolved.cause).toBe(transportErr);
    expect(wrappedTransportResolved.message).toBe('ECONNRESET transport error');
    expect(extractAiBrowserQaSessionAccounting(wrappedTransportResolved)).toEqual({
      settledSpendMicroUsd: '350000',
      billingUnresolved: false,
      spendCapExceeded: false,
    });

    const artifactReadErr = new Error('ENOENT post-settlement artifact read failure');
    const wrappedUnresolved = wrapAiBrowserQaSessionError(artifactReadErr, {
      settledSpendMicroUsd: '250000',
      billingUnresolved: true,
      spendCapExceeded: false,
    });
    expect(wrappedUnresolved).toBeInstanceOf(OpcError);
    expect(wrappedUnresolved.code).toBe('BUDGET_EXCEEDED');
    expect(wrappedUnresolved.cause).toBe(artifactReadErr);
    expect(extractAiBrowserQaSessionAccounting(wrappedUnresolved)).toEqual({
      settledSpendMicroUsd: '250000',
      billingUnresolved: true,
      spendCapExceeded: false,
    });

    // Unrelated errors return null accounting
    expect(extractAiBrowserQaSessionAccounting(new Error('plain error'))).toBeNull();
    expect(
      extractAiBrowserQaSessionAccounting(new OpcError('VALIDATION_ERROR', 'no accounting')),
    ).toBeNull();

    // 3. runAiBrowserQaSuite debits failed Goal A spend exactly once and passes reduced remaining budget to Goal B
    const outDirDebited = await mkdtemp(join(tmpdir(), 'opc-qa-f001-debit-'));
    const outDirUnresolvedThrow = await mkdtemp(join(tmpdir(), 'opc-qa-f001-unresolved-'));
    const outDirExhaustThrow = await mkdtemp(join(tmpdir(), 'opc-qa-f001-exhaust-'));

    try {
      const observedBudgets: bigint[] = [];
      const debitedSuite = await runAiBrowserQaSuite({
        outputDir: outDirDebited,
        goals: ['A', 'B'],
        liveVision: true,
        maxBudgetMicroUsd: 2_000_000n,
        runSingleSession: async (opts) => {
          observedBudgets.push(opts.maxBudgetMicroUsd ?? -1n);
          if (opts.goalId === 'A') {
            throw wrapAiBrowserQaSessionError(
              new Error('ENOENT post-settlement artifact read failure'),
              {
                settledSpendMicroUsd: '1400000',
                billingUnresolved: false,
                spendCapExceeded: false,
              },
            );
          }
          return {
            mode: 'live-multimodal',
            modelId: 'codex/gpt-6.2-sol',
            goalId: 'B',
            goalPrompt: 'Goal B',
            harnessStatus: 'SUBMITTED_FOR_VERIFICATION',
            stepResultId: 'sr-b',
            artifactId: 'art-b',
            storageRef: 'art/b',
            contentHash: 'hash-b',
            verifiedArtifactBytes: 64,
            visitedPages: ['#/home'],
            observedPages: [],
            toolCalls: [],
            savedScreenshots: [],
            findings: [],
            goalVerification: { passed: true, checks: [], failureReasons: [] },
            spendMicroUsd: '150000',
            billingUnresolved: false,
            spendCapExceeded: false,
            proxyStats: { allowedCount: 1, deniedCount: 0 },
            tokenLeaked: false,
          };
        },
      });

      expect(observedBudgets).toEqual([2_000_000n, 600_000n]);
      expect(debitedSuite.totalSpendMicroUsd).toBe('1550000');
      expect(debitedSuite.remainingBudgetMicroUsd).toBe('450000');
      expect(debitedSuite.goalOutcomes[0]?.spendMicroUsd).toBe('1400000');
      expect(debitedSuite.goalOutcomes[0]?.status).toBe('failed');
      expect(debitedSuite.goalOutcomes[1]?.spendMicroUsd).toBe('150000');
      expect(debitedSuite.goalOutcomes[1]?.status).toBe('passed');
      expect(debitedSuite.suiteStatus).toBe('FAILED');

      // 4. Goal A throws wrapped non-OpcError cause with billingUnresolved: true -> Goal B MUST NOT be dispatched
      const dispatchedWhenUnresolved: string[] = [];
      const unresolvedThrowSuite = await runAiBrowserQaSuite({
        outputDir: outDirUnresolvedThrow,
        goals: ['A', 'B'],
        liveVision: true,
        maxBudgetMicroUsd: 2_000_000n,
        runSingleSession: async (opts) => {
          dispatchedWhenUnresolved.push(opts.goalId!);
          throw wrapAiBrowserQaSessionError(new Error('ECONNRESET transport error'), {
            settledSpendMicroUsd: '400000',
            billingUnresolved: true,
            spendCapExceeded: false,
          });
        },
      });
      expect(dispatchedWhenUnresolved).toEqual(['A']);
      expect(unresolvedThrowSuite.totalSpendMicroUsd).toBe('400000');
      expect(unresolvedThrowSuite.remainingBudgetMicroUsd).toBe('1600000');
      expect(unresolvedThrowSuite.suiteStatus).toBe('FAILED_BILLING_UNRESOLVED');
      expect(unresolvedThrowSuite.haltedReason).toMatch(/unresolved provider billing/i);
      expect(unresolvedThrowSuite.goalOutcomes.map((g) => g.status)).toEqual(['failed', 'skipped']);

      // 5. Goal A throws wrapped error consuming full cap -> Goal B skipped with INCOMPLETE_BUDGET_EXHAUSTED
      const dispatchedWhenExhausted: string[] = [];
      const exhaustThrowSuite = await runAiBrowserQaSuite({
        outputDir: outDirExhaustThrow,
        goals: ['A', 'B'],
        liveVision: true,
        maxBudgetMicroUsd: 2_000_000n,
        runSingleSession: async (opts) => {
          dispatchedWhenExhausted.push(opts.goalId!);
          throw wrapAiBrowserQaSessionError(new Error('post-settlement trace write failure'), {
            settledSpendMicroUsd: '2000000',
            billingUnresolved: false,
            spendCapExceeded: false,
          });
        },
      });
      expect(dispatchedWhenExhausted).toEqual(['A']);
      expect(exhaustThrowSuite.totalSpendMicroUsd).toBe('2000000');
      expect(exhaustThrowSuite.remainingBudgetMicroUsd).toBe('0');
      expect(exhaustThrowSuite.suiteStatus).toBe('INCOMPLETE_BUDGET_EXHAUSTED');
      expect(exhaustThrowSuite.goalOutcomes.map((g) => g.status)).toEqual(['failed', 'skipped']);
    } finally {
      await rm(outDirDebited, { recursive: true, force: true }).catch(() => undefined);
      await rm(outDirUnresolvedThrow, { recursive: true, force: true }).catch(() => undefined);
      await rm(outDirExhaustThrow, { recursive: true, force: true }).catch(() => undefined);
    }
  });

  it('fails closed when automatic screenshot bracket probing fails (never falling through to outer explicit snapshots), while still allowing explicit brackets when autoBracketAttempted is false/omitted (F-002)', () => {
    const stateA = [
      '- Page URL: http://127.0.0.1:45678/#/home',
      '- main [ref=e1]:',
      '  - region "欢迎概览" [ref=e2]',
      '  - form "向 AI 团队发起新工作" [ref=e3]',
    ].join('\n');

    const stateB = [
      '- Page URL: http://127.0.0.1:45678/#/tasks/11111111-1111-4111-8111-111111111111',
      '- main [ref=e10]:',
      '  - region "任务概况" [ref=e11]:',
      '    - heading "竞品分析任务" [level=1] [ref=e12]',
    ].join('\n');

    const makeCall = (
      callId: string,
      remote: string,
      extra: Partial<RecordedMcpCallEntry> = {},
    ): RecordedMcpCallEntry => ({
      callId,
      toolName: `mcp.qa_browser.${remote}`,
      arguments: {},
      durationMs: 10,
      outerIsError: false,
      remoteIsError: false,
      rejectedByPolicy: false,
      thrownError: null,
      outputText: '',
      capturedImageCount: remote === 'browser_take_screenshot' ? 1 : 0,
      ...extra,
    });

    // Negative 1: autoBracketAttempted: true with pre-probe=State B and post-probe=null,
    // surrounded by matching explicit snapshots of State A -> MUST fail closed (NOT bind State A!)
    const failedPostProbeCalls: readonly RecordedMcpCallEntry[] = [
      makeCall('snap-outer-pre', 'browser_snapshot', { outputText: stateA }),
      makeCall('shot-failed-probe', 'browser_take_screenshot', {
        autoBracketAttempted: true,
        preScreenshotSnapshotText: stateB,
        postScreenshotSnapshotText: null,
      }),
      makeCall('snap-outer-post', 'browser_snapshot', { outputText: stateA }),
    ];
    const failedPostProbeShots = [
      {
        callId: 'shot-failed-probe',
        path: '/tmp/shot-failed-probe.png',
        byteLength: 2048,
        mimeType: 'image/png' as const,
      },
    ];
    const failedPostCorr = correlateLiveObservedPagesAndScreenshots({
      recordedCalls: failedPostProbeCalls,
      savedScreenshots: failedPostProbeShots,
      requireBracketedScreenshots: true,
    });
    expect(failedPostCorr.boundScreenshotsByCallId.size).toBe(0);
    expect(failedPostCorr.unboundScreenshotCallIds).toEqual(['shot-failed-probe']);
    expect(failedPostCorr.observedPages.every((p) => p.screenshotCallId === null)).toBe(true);
    expect(failedPostCorr.observedPages.every((p) => p.bindingConfidence === 'unbound')).toBe(true);

    // Negative 2: autoBracketAttempted: true with BOTH probes null still fails closed despite matching outer snapshots
    const bothNullProbeCalls: readonly RecordedMcpCallEntry[] = [
      makeCall('snap-outer-pre-2', 'browser_snapshot', { outputText: stateA }),
      makeCall('shot-both-null-probes', 'browser_take_screenshot', {
        autoBracketAttempted: true,
        preScreenshotSnapshotText: null,
        postScreenshotSnapshotText: null,
      }),
      makeCall('snap-outer-post-2', 'browser_snapshot', { outputText: stateA }),
    ];
    const bothNullCorr = correlateLiveObservedPagesAndScreenshots({
      recordedCalls: bothNullProbeCalls,
      savedScreenshots: [
        {
          callId: 'shot-both-null-probes',
          path: '/tmp/shot-both-null-probes.png',
          byteLength: 2048,
          mimeType: 'image/png' as const,
        },
      ],
      requireBracketedScreenshots: true,
    });
    expect(bothNullCorr.boundScreenshotsByCallId.size).toBe(0);
    expect(bothNullCorr.unboundScreenshotCallIds).toEqual(['shot-both-null-probes']);

    // Positive: when autoBracketAttempted is omitted or false, explicit surrounding browser_snapshot brackets correlate cleanly
    for (const autoFlag of [undefined, false] as const) {
      const explicitBracketCalls: readonly RecordedMcpCallEntry[] = [
        makeCall('snap-explicit-pre', 'browser_snapshot', { outputText: stateA }),
        makeCall('shot-explicit-ok', 'browser_take_screenshot', {
          ...(autoFlag !== undefined ? { autoBracketAttempted: autoFlag } : {}),
        }),
        makeCall('snap-explicit-post', 'browser_snapshot', { outputText: stateA }),
      ];
      const explicitCorr = correlateLiveObservedPagesAndScreenshots({
        recordedCalls: explicitBracketCalls,
        savedScreenshots: [
          {
            callId: 'shot-explicit-ok',
            path: '/tmp/shot-explicit-ok.png',
            byteLength: 2048,
            mimeType: 'image/png' as const,
          },
        ],
        requireBracketedScreenshots: true,
      });
      expect(explicitCorr.unboundScreenshotCallIds).toEqual([]);
      expect(explicitCorr.ambiguousScreenshotCallIds).toEqual([]);
      const bound = explicitCorr.boundScreenshotsByCallId.get('shot-explicit-ok');
      expect(bound).toBeDefined();
      expect(bound?.pageKey).toBe('#/home');
      expect(bound?.bindingConfidence).toBe('bracketed');
      expect(bound?.snapshotCallId).toBe('snap-explicit-pre');
    }
  });

  it('rejects errored evidenceCallIds (outerIsError/remoteIsError) and ambiguous concrete entity claims in explicit-route and descriptive forms (F-003)', () => {
    const taskIdA = 'aaaaaaaa-1111-4111-8111-111111111111';
    const taskIdB = 'bbbbbbbb-2222-4222-8222-222222222222';
    const threadIdA = 'cccccccc-3333-4333-8333-333333333333';
    const threadIdB = 'dddddddd-4444-4444-8444-444444444444';

    const taskASnap = [
      `- Page URL: http://127.0.0.1:45678/#/tasks/${taskIdA}`,
      '- main [ref=e1]:',
      '  - region "任务概况" [ref=e2]:',
      '    - heading "任务 A" [level=1] [ref=e3]',
    ].join('\n');

    const threadASnap = [
      `- Page URL: http://127.0.0.1:45678/#/conversations/${threadIdA}`,
      '- main [ref=e1]:',
      '  - region "AI 对话工作区" [ref=e2]:',
      '    - heading "任务 A 对话" [level=1] [ref=e3]',
      '    - button "任务详情" [ref=e4]',
    ].join('\n');

    const makeCall = (
      callId: string,
      remote: string,
      extra: Partial<RecordedMcpCallEntry> = {},
    ): RecordedMcpCallEntry => ({
      callId,
      toolName: `mcp.qa_browser.${remote}`,
      arguments: {},
      durationMs: 10,
      outerIsError: false,
      remoteIsError: false,
      rejectedByPolicy: false,
      thrownError: null,
      outputText: '',
      capturedImageCount: remote === 'browser_take_screenshot' ? 1 : 0,
      ...extra,
    });

    const recordedCalls: readonly RecordedMcpCallEntry[] = [
      makeCall('snap-task-a', 'browser_snapshot', { outputText: taskASnap }),
      makeCall('shot-task-a', 'browser_take_screenshot', {
        autoBracketAttempted: true,
        preScreenshotSnapshotText: taskASnap,
        postScreenshotSnapshotText: taskASnap,
      }),
      makeCall('click-ok', 'browser_click', { arguments: { target: 'e3' } }),
      makeCall('click-outer-err', 'browser_click', {
        arguments: { target: 'e99' },
        outerIsError: true,
      }),
      makeCall('click-remote-err', 'browser_click', {
        arguments: { target: 'e100' },
        remoteIsError: true,
      }),
      makeCall('nav-thread-a', 'browser_navigate', {
        arguments: { url: `http://127.0.0.1:45678/#/conversations/${threadIdA}` },
      }),
      makeCall('snap-thread-a', 'browser_snapshot', { outputText: threadASnap }),
      makeCall('shot-thread-a', 'browser_take_screenshot', {
        autoBracketAttempted: true,
        preScreenshotSnapshotText: threadASnap,
        postScreenshotSnapshotText: threadASnap,
      }),
    ];

    const savedScreenshots = [
      { callId: 'shot-task-a', path: '/tmp/shot-task-a.png', byteLength: 2048, mimeType: 'image/png' as const },
      { callId: 'shot-thread-a', path: '/tmp/shot-thread-a.png', byteLength: 2048, mimeType: 'image/png' as const },
    ];

    const baseFinding = {
      id: 'F003-TEST',
      page: `#/tasks/${taskIdA}`,
      viewport: '1440x900',
      criterion: 'Status clarity',
      severity: 'P1',
      summary: 'Task header status label wraps awkwardly.',
      userAction: 'Open task detail',
      expectedBehavior: 'Single-line status pill',
      actualBehavior: 'Status pill wraps onto two lines',
      evidenceCallIds: ['snap-task-a', 'click-ok', 'shot-task-a'],
      screenshotCallId: 'shot-task-a',
    };

    // Positive: valid non-errored evidenceCallIds + single unambiguous task identity + exact viewport passes
    const validTaskRes = parseAndValidateLiveQaOutput({
      verifiedArtifactText: JSON.stringify({ findings: [baseFinding] }),
      recordedCalls,
      savedScreenshots,
      requireBracketedScreenshots: true,
    });
    expect(validTaskRes).toHaveLength(1);

    // Positive: descriptive single unambiguous task identity passes
    const validDescriptiveTaskRes = parseAndValidateLiveQaOutput({
      verifiedArtifactText: JSON.stringify({
        findings: [{ ...baseFinding, page: `Task Detail (${taskIdA})` }],
      }),
      recordedCalls,
      savedScreenshots,
      requireBracketedScreenshots: true,
    });
    expect(validDescriptiveTaskRes).toHaveLength(1);

    // Positive: single unambiguous thread identity + exact viewport passes
    const validThreadRes = parseAndValidateLiveQaOutput({
      verifiedArtifactText: JSON.stringify({
        findings: [
          {
            ...baseFinding,
            id: 'F003-THREAD',
            page: `Conversation Thread #/conversations/${threadIdA}`,
            evidenceCallIds: ['snap-thread-a', 'shot-thread-a'],
            screenshotCallId: 'shot-thread-a',
          },
        ],
      }),
      recordedCalls,
      savedScreenshots,
      requireBracketedScreenshots: true,
    });
    expect(validThreadRes).toHaveLength(1);

    // Negative: evidenceCallIds pointing to a non-screenshot call with outerIsError: true -> REJECTED
    expect(() =>
      parseAndValidateLiveQaOutput({
        verifiedArtifactText: JSON.stringify({
          findings: [
            {
              ...baseFinding,
              evidenceCallIds: ['snap-task-a', 'click-outer-err', 'shot-task-a'],
            },
          ],
        }),
        recordedCalls,
        savedScreenshots,
        requireBracketedScreenshots: true,
      }),
    ).toThrow(/failed\/errored callId "click-outer-err".*outerIsError=true/i);

    // Negative: evidenceCallIds pointing to a non-screenshot call with remoteIsError: true -> REJECTED
    expect(() =>
      parseAndValidateLiveQaOutput({
        verifiedArtifactText: JSON.stringify({
          findings: [
            {
              ...baseFinding,
              evidenceCallIds: ['snap-task-a', 'click-remote-err', 'shot-task-a'],
            },
          ],
        }),
        recordedCalls,
        savedScreenshots,
        requireBracketedScreenshots: true,
      }),
    ).toThrow(/failed\/errored callId "click-remote-err".*remoteIsError=true/i);

    // Negative: ambiguous concrete entity claims in explicit-route form AND descriptive form -> REJECTED
    const ambiguousTaskPages = [
      `#/tasks/${taskIdA} vs #/tasks/${taskIdB}`,
      `task ${taskIdA} compared with ${taskIdB}`,
      `#/tasks/${taskIdB}`,
    ];
    for (const badPage of ambiguousTaskPages) {
      expect(() =>
        parseAndValidateLiveQaOutput({
          verifiedArtifactText: JSON.stringify({
            findings: [{ ...baseFinding, page: badPage }],
          }),
          recordedCalls,
          savedScreenshots,
          requireBracketedScreenshots: true,
        }),
      ).toThrow(/does not match bound screenshot/i);
    }

    // Negative: viewport mismatch rejected
    expect(() =>
      parseAndValidateLiveQaOutput({
        verifiedArtifactText: JSON.stringify({
          findings: [{ ...baseFinding, viewport: '1280x720' }],
        }),
        recordedCalls,
        savedScreenshots,
        requireBracketedScreenshots: true,
      }),
    ).toThrow(/viewport/i);

    // Direct unit checks on doesFindingPageMatchBoundScreenshot (UUID & descriptive entity IDs)
    const boundTaskA: BoundQaScreenshot = {
      callId: 'shot-task-a',
      path: '/tmp/shot-task-a.png',
      byteLength: 2048,
      mimeType: 'image/png',
      url: `http://127.0.0.1:45678/#/tasks/${taskIdA}`,
      hashRoute: `#/tasks/${taskIdA}`,
      pageKey: `#/tasks/${taskIdA}`,
      routeId: 'task-detail',
      title: 'OPC OS',
      viewport: '1440x900',
      snapshotCallId: 'snap-task-a',
      mainContentHash: 'hash-a',
      bindingConfidence: 'bracketed',
      contentVerified: true,
      matchedLandmark: 'region "任务概况"',
      snapshotText: taskASnap,
    };
    const boundTaskShort: BoundQaScreenshot = {
      ...boundTaskA,
      url: 'http://127.0.0.1:45678/#/tasks/task-101',
      hashRoute: '#/tasks/task-101',
      pageKey: '#/tasks/task-101',
    };
    const boundThreadA: BoundQaScreenshot = {
      ...boundTaskA,
      callId: 'shot-thread-a',
      url: `http://127.0.0.1:45678/#/conversations/${threadIdA}`,
      hashRoute: `#/conversations/${threadIdA}`,
      pageKey: `#/conversations/${threadIdA}`,
      routeId: 'conversation-thread',
      snapshotText: threadASnap,
    };

    expect(doesFindingPageMatchBoundScreenshot(`#/tasks/${taskIdA}`, boundTaskA)).toBe(true);
    expect(doesFindingPageMatchBoundScreenshot(`task ${taskIdA}`, boundTaskA)).toBe(true);
    expect(
      doesFindingPageMatchBoundScreenshot(`#/tasks/${taskIdA} vs #/tasks/${taskIdB}`, boundTaskA),
    ).toBe(false);
    expect(
      doesFindingPageMatchBoundScreenshot(`task ${taskIdA} compared with ${taskIdB}`, boundTaskA),
    ).toBe(false);
    expect(
      doesFindingPageMatchBoundScreenshot('task task-101 compared with task-202', boundTaskShort),
    ).toBe(false);
    expect(doesFindingPageMatchBoundScreenshot('task task-101', boundTaskShort)).toBe(true);
    expect(
      doesFindingPageMatchBoundScreenshot(`#/conversations/${threadIdA}`, boundThreadA),
    ).toBe(true);
    expect(
      doesFindingPageMatchBoundScreenshot(
        `#/conversations/${threadIdA} vs #/conversations/${threadIdB}`,
        boundThreadA,
      ),
    ).toBe(false);
    expect(
      doesFindingPageMatchBoundScreenshot(
        `thread ${threadIdA} compared with ${threadIdB}`,
        boundThreadA,
      ),
    ).toBe(false);

    // F-003 Round 2: mixed multi-route descriptive labels & mismatched concrete entity kinds MUST be rejected
    const boundApprovals: BoundQaScreenshot = {
      ...boundTaskA,
      callId: 'shot-approvals',
      url: 'http://127.0.0.1:45678/#/approvals',
      hashRoute: '#/approvals',
      pageKey: '#/approvals',
      routeId: 'approvals',
      snapshotText: '- main:\n  - heading "待我审批" [level=1]',
    };
    const boundHome: BoundQaScreenshot = {
      ...boundTaskA,
      callId: 'shot-home',
      url: 'http://127.0.0.1:45678/#/home',
      hashRoute: '#/home',
      pageKey: '#/home',
      routeId: 'home',
      snapshotText: '- main:\n  - form "向 AI 团队发起新工作"',
    };

    // Mixed descriptive route labels rejected against single bound page
    expect(doesFindingPageMatchBoundScreenshot('Approvals / Deliverables', boundApprovals)).toBe(false);
    expect(doesFindingPageMatchBoundScreenshot('Home & Settings', boundHome)).toBe(false);
    expect(doesFindingPageMatchBoundScreenshot('Deliverables (#/approvals)', boundApprovals)).toBe(false);
    expect(doesFindingPageMatchBoundScreenshot('Unknown Unrecognized View', boundApprovals)).toBe(false);

    // Concrete entity kind mismatch rejected (Conversation Thread <taskId> vs task-detail; Task Detail <threadId> vs conversation-thread)
    expect(
      doesFindingPageMatchBoundScreenshot(`Conversation Thread ${taskIdA}`, boundTaskA),
    ).toBe(false);
    expect(
      doesFindingPageMatchBoundScreenshot(`Conversation Thread #/tasks/${taskIdA}`, boundTaskA),
    ).toBe(false);
    expect(
      doesFindingPageMatchBoundScreenshot(`Task Detail ${threadIdA}`, boundThreadA),
    ).toBe(false);
    expect(
      doesFindingPageMatchBoundScreenshot(`Task ${threadIdA}`, boundThreadA),
    ).toBe(false);
    expect(
      doesFindingPageMatchBoundScreenshot(`Task Detail #/conversations/${threadIdA}`, boundThreadA),
    ).toBe(false);
    expect(doesFindingPageMatchBoundScreenshot(taskIdA, boundTaskA)).toBe(false);

    // Canonical page keys & clean single-route matching labels continue to be accepted
    expect(doesFindingPageMatchBoundScreenshot('#/approvals', boundApprovals)).toBe(true);
    expect(doesFindingPageMatchBoundScreenshot('待我审批', boundApprovals)).toBe(true);
    expect(doesFindingPageMatchBoundScreenshot(`Task Detail ${taskIdA}`, boundTaskA)).toBe(true);
    expect(doesFindingPageMatchBoundScreenshot(`任务详情 ${taskIdA}`, boundTaskA)).toBe(true);
    expect(
      doesFindingPageMatchBoundScreenshot(`Conversation Thread ${threadIdA}`, boundThreadA),
    ).toBe(true);

    // F-003 Round 3: complete-form canonical matching rejects real-nav mixed strings and unrecognized extra text
    const boundOpsGovernance: BoundQaScreenshot = {
      ...boundTaskA,
      callId: 'shot-ops-governance',
      url: 'http://127.0.0.1:45678/#/ops/governance',
      hashRoute: '#/ops/governance',
      pageKey: '#/ops/governance',
      routeId: 'ops-governance',
      snapshotText: '- main:\n  - heading "治理与安全控制" [level=1]',
    };
    const boundOpsExecution: BoundQaScreenshot = {
      ...boundTaskA,
      callId: 'shot-ops-execution',
      url: 'http://127.0.0.1:45678/#/ops/execution',
      hashRoute: '#/ops/execution',
      pageKey: '#/ops/execution',
      routeId: 'ops-execution',
      snapshotText: '- main:\n  - heading "Execution & Runtime" [level=1]',
    };

    expect(
      doesFindingPageMatchBoundScreenshot('治理与安全 / 执行与运行态', boundOpsGovernance),
    ).toBe(false);
    expect(
      doesFindingPageMatchBoundScreenshot('执行与运行态 (#/ops/governance)', boundOpsGovernance),
    ).toBe(false);
    expect(
      doesFindingPageMatchBoundScreenshot('未知页面 (#/ops/governance)', boundOpsGovernance),
    ).toBe(false);
    expect(
      doesFindingPageMatchBoundScreenshot('任意未知页面 (#/ops/governance)', boundOpsGovernance),
    ).toBe(false);
    expect(
      doesFindingPageMatchBoundScreenshot('治理与安全 / 未知页面', boundOpsGovernance),
    ).toBe(false);
    expect(
      doesFindingPageMatchBoundScreenshot(
        '治理与安全 / 执行与运行态 (#/ops/governance)',
        boundOpsGovernance,
      ),
    ).toBe(false);
    expect(doesFindingPageMatchBoundScreenshot('工作台 / 未知页面', boundHome)).toBe(false);
    expect(
      doesFindingPageMatchBoundScreenshot(`Task Detail ${taskIdA} / Approvals`, boundTaskA),
    ).toBe(false);
    expect(
      doesFindingPageMatchBoundScreenshot('#/ops/governance (执行与运行态)', boundOpsGovernance),
    ).toBe(false);
    expect(
      doesFindingPageMatchBoundScreenshot('治理与安全 (#/ops/governance)', boundOpsGovernance),
    ).toBe(true);
    expect(
      doesFindingPageMatchBoundScreenshot('#/ops/governance (治理与安全)', boundOpsGovernance),
    ).toBe(true);
    expect(doesFindingPageMatchBoundScreenshot('执行与运行态', boundOpsExecution)).toBe(true);
  });

  it('distinguishes redirected general inbox hub (conversations) from concrete task threads (conversation-thread) without double-counting screenshots (F-004)', async () => {
    const generalThreadId = 'b0972012-92ca-48d3-aca9-b073cf2b5298';
    const taskThreadId = 'fca81f49-f80e-41e4-a146-1273a7a1dd39';

    // Structure matching docs/evidence/batch5.3-autonomous-ux/live-campaign-after/goal-A/ai-browser-qa-trace.json
    const generalInboxHubSnapshot = [
      '### Page',
      `- Page URL: http://127.0.0.1:58815/#/conversations/${generalThreadId}`,
      '- Page Title: OPC OS — Founder Console v1.3',
      '### Snapshot',
      '```yaml',
      '- generic [ref=f1e12]:',
      '  - main [ref=f1e109]:',
      '    - region "AI 对话工作区" [ref=f1e193]:',
      '      - complementary "会话与任务列表" [ref=f1e195]:',
      '        - generic [ref=f1e212]: 总台入口',
      '      - generic [ref=f1e231]:',
      '        - generic [ref=f1e234]:',
      '          - heading "AI 总台对话" [level=1] [ref=f1e235]',
      '          - generic [ref=f1e236]: 总台入口',
      '        - button "收起任务栏" [expanded] [ref=f1e239]',
      '```',
    ].join('\n');

    const taskConversationThreadSnapshot = [
      '### Page',
      `- Page URL: http://127.0.0.1:58815/#/conversations/${taskThreadId}`,
      '- Page Title: OPC OS — Founder Console v1.3',
      '### Snapshot',
      '```yaml',
      '- generic [ref=f1e12]:',
      '  - main [ref=f1e109]:',
      '    - region "AI 对话工作区" [ref=f1e193]:',
      '      - complementary "会话与任务列表" [ref=f1e195]:',
      '        - generic [ref=f1e212]: 总台入口',
      '      - generic [ref=f1e231]:',
      '        - generic [ref=f1e234]:',
      '          - heading "AI 竞品深度调研" [level=1] [ref=f1e366]',
      '          - generic [ref=f1e236]: 等待验收',
      '        - generic [ref=f1e238]:',
      '          - button "任务详情" [ref=f1e368] [cursor=pointer]',
      '          - button "收起任务栏" [expanded] [ref=f1e239]',
      '```',
    ].join('\n');

    const hubWithTaskDetailButton = [
      `- Page URL: http://127.0.0.1:58815/#/conversations/${taskThreadId}`,
      '- main [ref=e1]:',
      '  - heading "AI 总台对话" [level=1] [ref=e2]',
      '  - generic [ref=e3]: 总台入口',
      '  - button "任务详情" [ref=e4]',
    ].join('\n');

    // Direct predicate & classifier checks
    expect(isVerifiedGeneralInboxHubSnapshot(generalInboxHubSnapshot)).toBe(true);
    expect(isVerifiedGeneralInboxHubSnapshot(taskConversationThreadSnapshot)).toBe(false);
    expect(isVerifiedGeneralInboxHubSnapshot(hubWithTaskDetailButton)).toBe(false);
    expect(isVerifiedGeneralInboxHubSnapshot('')).toBe(false);

    expect(
      classifyObservedPageCoverageRoute(
        { routeId: 'conversation-thread' },
        generalInboxHubSnapshot,
      ),
    ).toBe('conversations');
    expect(
      classifyObservedPageCoverageRoute(
        { routeId: 'conversation-thread' },
        taskConversationThreadSnapshot,
      ),
    ).toBe('conversation-thread');
    expect(
      classifyObservedPageCoverageRoute({ routeId: 'conversations' }, generalInboxHubSnapshot),
    ).toBe('conversations');
    expect(classifyObservedPageCoverageRoute({}, generalInboxHubSnapshot)).toBeNull();

    const makeShotCall = (callId: string, snapshotText: string): RecordedMcpCallEntry => ({
      callId,
      toolName: 'mcp.qa_browser.browser_take_screenshot',
      arguments: {},
      durationMs: 20,
      outerIsError: false,
      remoteIsError: false,
      rejectedByPolicy: false,
      thrownError: null,
      outputText: '[image: image/png]',
      capturedImageCount: 1,
      autoBracketAttempted: true,
      preScreenshotSnapshotText: snapshotText,
      postScreenshotSnapshotText: snapshotText,
    });

    const makeRouteResult = (params: {
      readonly goalId: (typeof ALL_AI_QA_GOAL_IDS)[number];
      readonly observedPages: readonly ObservedVisitedPage[];
      readonly toolCalls?: readonly RecordedMcpCallEntry[];
    }): AiBrowserQaRunResult => ({
      mode: 'live-multimodal',
      modelId: 'codex/gpt-6.2-sol',
      goalId: params.goalId,
      goalPrompt: `Goal ${params.goalId}`,
      harnessStatus: 'SUBMITTED_FOR_VERIFICATION',
      stepResultId: 'sr-f004',
      artifactId: 'art-f004',
      storageRef: 'art/f004',
      contentHash: 'hash',
      verifiedArtifactBytes: 64,
      visitedPages: params.observedPages.map((p) => p.hashRoute),
      observedPages: params.observedPages,
      toolCalls: params.toolCalls ?? [],
      savedScreenshots: [],
      findings: [],
      goalVerification: {
        passed: true,
        checks: [{ name: 'mock', passed: true, detail: 'ok' }],
        failureReasons: [],
      },
      spendMicroUsd: '10000',
      billingUnresolved: false,
      spendCapExceeded: false,
      proxyStats: { allowedCount: 1, deniedCount: 0 },
      tokenLeaked: false,
    });

    const makeGenericPage = (
      goalId: string,
      routeId: ObservedQaRouteId,
      idx: number,
    ): ObservedVisitedPage => ({
      routeId,
      pageKey: `#/${routeId}`,
      viewport: '1440x900',
      bindingConfidence: 'bracketed',
      url: `http://127.0.0.1:58815/#/${routeId}`,
      hashRoute: `#/${routeId}`,
      title: 'OPC OS',
      snapshotCallId: `snap-${goalId}-${idx}`,
      screenshotCallId: `shot-${goalId}-${idx}`,
      screenshotPath: `/tmp/shot-${goalId}-${idx}.png`,
      expectedRoute: `#/${routeId}`,
      routeMatched: true,
      contentVerified: true,
      matchedLandmark: 'heading "ok"',
    });

    const hubObservedPage: ObservedVisitedPage = {
      routeId: 'conversation-thread',
      pageKey: `#/conversations/${generalThreadId}`,
      viewport: '1440x900',
      bindingConfidence: 'bracketed',
      url: `http://127.0.0.1:58815/#/conversations/${generalThreadId}`,
      hashRoute: `#/conversations/${generalThreadId}`,
      title: 'OPC OS — Founder Console v1.3',
      snapshotCallId: 'snap-hub',
      screenshotCallId: 'shot-hub',
      screenshotPath: '/tmp/shot-hub.png',
      expectedRoute: `#/conversations/${generalThreadId}`,
      routeMatched: true,
      contentVerified: true,
      matchedLandmark: 'region "AI 对话工作区"',
    };

    const taskThreadObservedPage: ObservedVisitedPage = {
      routeId: 'conversation-thread',
      pageKey: `#/conversations/${taskThreadId}`,
      viewport: '1440x900',
      bindingConfidence: 'bracketed',
      url: `http://127.0.0.1:58815/#/conversations/${taskThreadId}`,
      hashRoute: `#/conversations/${taskThreadId}`,
      title: 'OPC OS — Founder Console v1.3',
      snapshotCallId: 'snap-task',
      screenshotCallId: 'shot-task',
      screenshotPath: '/tmp/shot-task.png',
      expectedRoute: `#/conversations/${taskThreadId}`,
      routeMatched: true,
      contentVerified: true,
      matchedLandmark: 'region "AI 对话工作区"',
    };

    // Remaining 14 non-conversation routes across Core Goals A..G
    const nonConversationRoutesByGoal: Readonly<
      Record<CoreAiQaGoalId, readonly ObservedQaRouteId[]>
    > = {
      A: ['home', 'tasks', 'task-detail', 'deliverables'],
      B: ['home', 'approvals', 'settings'],
      C: ['approvals', 'ops-governance'],
      D: ['ops-agents', 'ops-execution', 'ops-models', 'ops-memory'],
      E: ['tasks', 'ops-system'],
      F: ['ops-capabilities', 'ops-evolution'],
      G: ['task-detail'],
    };

    const outDirHubOnly = await mkdtemp(join(tmpdir(), 'opc-qa-f004-hub-only-'));
    const outDirHubAndTask = await mkdtemp(join(tmpdir(), 'opc-qa-f004-hub-and-task-'));

    try {
      // Negative: ONLY general inbox hub captured (after redirect) -> conversations=YES, conversation-thread=NO (15/16, FAILED)
      const hubOnlySuite = await runAiBrowserQaSuite({
        outputDir: outDirHubOnly,
        goals: CORE_AI_QA_GOAL_IDS,
        liveVision: true,
        maxBudgetMicroUsd: 500_000n,
        runSingleSession: async (opts) => {
          const gid = opts.goalId as CoreAiQaGoalId;
          const basePages = nonConversationRoutesByGoal[gid].map((r, i) =>
            makeGenericPage(gid, r, i),
          );
          if (gid === 'A') {
            return makeRouteResult({
              goalId: gid,
              observedPages: [...basePages, hubObservedPage],
              toolCalls: [makeShotCall('shot-hub', generalInboxHubSnapshot)],
            });
          }
          return makeRouteResult({ goalId: gid, observedPages: basePages });
        },
      });
      expect(hubOnlySuite.routeCoverage.perRouteEvidence['conversations'].covered).toBe(true);
      expect(
        hubOnlySuite.routeCoverage.perRouteEvidence['conversations'].sampleScreenshotCallId,
      ).toBe('shot-hub');
      expect(hubOnlySuite.routeCoverage.perRouteEvidence['conversation-thread'].covered).toBe(
        false,
      );
      expect(hubOnlySuite.routeCoverage.coveredRoutes).toHaveLength(15);
      expect(hubOnlySuite.routeCoverage.missingRoutes).toEqual(['conversation-thread']);
      expect(hubOnlySuite.suiteStatus).toBe('FAILED');
      const hubOnlyMd = await readFile(join(outDirHubOnly, 'ai-ux-suite-summary.md'), 'utf8');
      expect(hubOnlyMd).toContain('15/16');
      expect(hubOnlyMd).toContain('| `conversations` | `#/conversations` | YES |');
      expect(hubOnlyMd).toContain('| `conversation-thread` | `#/conversations/:threadId` | NO |');

      // Positive: BOTH general inbox hub (shot-hub) AND concrete task thread (shot-task) -> distinct screenshotCallIds & 16/16 PASSED
      const bothSuite = await runAiBrowserQaSuite({
        outputDir: outDirHubAndTask,
        goals: CORE_AI_QA_GOAL_IDS,
        liveVision: true,
        maxBudgetMicroUsd: 500_000n,
        runSingleSession: async (opts) => {
          const gid = opts.goalId as CoreAiQaGoalId;
          const basePages = nonConversationRoutesByGoal[gid].map((r, i) =>
            makeGenericPage(gid, r, i),
          );
          if (gid === 'A') {
            return makeRouteResult({
              goalId: gid,
              observedPages: [...basePages, hubObservedPage, taskThreadObservedPage],
              toolCalls: [
                makeShotCall('shot-hub', generalInboxHubSnapshot),
                makeShotCall('shot-task', taskConversationThreadSnapshot),
              ],
            });
          }
          return makeRouteResult({ goalId: gid, observedPages: basePages });
        },
      });
      expect(bothSuite.routeCoverage.perRouteEvidence['conversations'].covered).toBe(true);
      expect(
        bothSuite.routeCoverage.perRouteEvidence['conversations'].sampleScreenshotCallId,
      ).toBe('shot-hub');
      expect(bothSuite.routeCoverage.perRouteEvidence['conversation-thread'].covered).toBe(true);
      expect(
        bothSuite.routeCoverage.perRouteEvidence['conversation-thread'].sampleScreenshotCallId,
      ).toBe('shot-task');
      expect(
        bothSuite.routeCoverage.perRouteEvidence['conversations'].sampleScreenshotCallId,
      ).not.toBe(
        bothSuite.routeCoverage.perRouteEvidence['conversation-thread'].sampleScreenshotCallId,
      );
      expect(bothSuite.routeCoverage.coveredRoutes).toHaveLength(16);
      expect(bothSuite.routeCoverage.missingRoutes).toEqual([]);
      expect(bothSuite.suiteStatus).toBe('PASSED');
    } finally {
      await rm(outDirHubOnly, { recursive: true, force: true }).catch(() => undefined);
      await rm(outDirHubAndTask, { recursive: true, force: true }).catch(() => undefined);
    }
  });

  it('enforces post-action UI and PG state verifiers for Goal B and Goal G (F-005)', () => {
    const seededTaskIdB = 'bbbbbbbb-1111-4111-8111-111111111111';
    const makeBoundEntry = (
      routeId: ObservedQaRouteId,
      pageKey: string,
      text: string,
      extra?: Partial<BoundPageWithText['page']>,
    ): BoundPageWithText => ({
      page: {
        routeId,
        pageKey,
        hashRoute: pageKey,
        snapshotCallId: `snap-${routeId}`,
        screenshotCallId: `shot-${routeId}`,
        bindingConfidence: 'bracketed',
        contentVerified: true,
        matchedLandmark: 'heading "ok"',
        ...extra,
      },
      text,
    });

    // --- Goal B: verifyGoalBPostAnswerUi ---
    const preAnswerApprovalsText = [
      '- Page URL: http://127.0.0.1:45678/#/approvals',
      '- main [ref=e1]:',
      '  - heading "待我审批" [level=1] [ref=e2]',
      '  - generic [ref=e3]: 确认目标行业与渠道偏好',
      '  - generic [ref=e4]: 等待澄清 · 待补充澄清',
      '  - button "提交答复" [ref=e5]',
      '  - button "提交澄清答复" [ref=e6]',
    ].join('\n');

    const preAnswerTaskDetailText = [
      `- Page URL: http://127.0.0.1:45678/#/tasks/${seededTaskIdB}`,
      '- main [ref=e1]:',
      '  - region "任务概况" [ref=e2]:',
      '    - heading "季度渠道增长策略澄清任务" [level=1] [ref=e3]',
      '    - generic [ref=e4]: 等待你补充信息',
      '    - paragraph [ref=e5]: 共 2 个步骤，暂无已验收通过的步骤。',
    ].join('\n');

    const postAnswerApprovalsText = [
      '- Page URL: http://127.0.0.1:45678/#/approvals',
      '- main [ref=e1]:',
      '  - heading "待我审批" [level=1] [ref=e2]',
      '  - status [ref=e3]: 已提交对「确认目标行业与渠道偏好」的澄清答复，AI 团队正在继续推进执行。',
    ].join('\n');

    const postAnswerTaskDetailText = [
      `- Page URL: http://127.0.0.1:45678/#/tasks/${seededTaskIdB}`,
      '- main [ref=e1]:',
      '  - region "任务概况" [ref=e2]:',
      '    - heading "季度渠道增长策略澄清任务" [level=1] [ref=e3]',
      '    - generic [ref=e4]: 等待验收',
      '    - button "核对待验收成果" [ref=e5]',
    ].join('\n');

    // Negative: pre-answer #/approvals rejected
    expect(
      verifyGoalBPostAnswerUi({
        seededTaskId: seededTaskIdB,
        boundPages: [makeBoundEntry('approvals', '#/approvals', preAnswerApprovalsText)],
      }).passed,
    ).toBe(false);

    // Negative: pre-answer #/tasks/:id (with 等待你补充信息 + 暂无已验收通过的步骤) rejected
    expect(
      verifyGoalBPostAnswerUi({
        seededTaskId: seededTaskIdB,
        boundPages: [
          makeBoundEntry('task-detail', `#/tasks/${seededTaskIdB}`, preAnswerTaskDetailText),
        ],
      }).passed,
    ).toBe(false);

    // Positive: post-answer #/approvals accepted
    const goalBApprovalsPass = verifyGoalBPostAnswerUi({
      seededTaskId: seededTaskIdB,
      boundPages: [makeBoundEntry('approvals', '#/approvals', postAnswerApprovalsText)],
    });
    expect(goalBApprovalsPass.passed).toBe(true);
    expect(goalBApprovalsPass.matchedPageKey).toBe('#/approvals');

    // Positive: post-answer #/tasks/:id accepted
    const goalBTaskDetailPass = verifyGoalBPostAnswerUi({
      seededTaskId: seededTaskIdB,
      boundPages: [
        makeBoundEntry('task-detail', `#/tasks/${seededTaskIdB}`, postAnswerTaskDetailText),
      ],
    });
    expect(goalBTaskDetailPass.passed).toBe(true);
    expect(goalBTaskDetailPass.matchedPageKey).toBe(`#/tasks/${seededTaskIdB}`);

    // --- Goal G: verifyGoalGRevisionState & verifyGoalGPostRevisionUi ---
    const targetTaskIdG = 'gggggggg-1111-4111-8111-111111111111';
    const upgradedTaskRow = {
      id: targetTaskIdG,
      title: '全国季度渠道复盘专项任务',
      goal: '整理全国主要区域季度渠道转化基线并新增华东区渠道复盘步骤',
      status: 'RUNNING',
      plan_version: 2,
    };

    // Negative 1: broad '华东' step without exact '华东区渠道复盘' -> REJECTED
    const broadStepRes = verifyGoalGRevisionState({
      targetTaskId: targetTaskIdG,
      targetTask: upgradedTaskRow,
      targetSteps: [
        {
          step_key: 'step_1',
          title: '华东区域概览汇总',
          status: 'READY',
          plan_version: 2,
          in_active_plan: true,
        },
      ],
      companyTasks: [upgradedTaskRow],
    });
    expect(broadStepRes.passed).toBe(false);
    expect(broadStepRes.planUpgradedWithRequestedStep).toBe(false);

    // Negative 2: cancelled '华东区渠道复盘' step -> REJECTED
    const cancelledStepRes = verifyGoalGRevisionState({
      targetTaskId: targetTaskIdG,
      targetTask: upgradedTaskRow,
      targetSteps: [
        {
          step_key: 'step_2',
          title: '华东区渠道复盘',
          status: 'CANCELLED',
          plan_version: 2,
          in_active_plan: true,
        },
      ],
      companyTasks: [upgradedTaskRow],
    });
    expect(cancelledStepRes.passed).toBe(false);
    expect(cancelledStepRes.planUpgradedWithRequestedStep).toBe(false);

    // Negative 3: duplicate task (sameTitleCount > 1) -> REJECTED
    const duplicateTaskRes = verifyGoalGRevisionState({
      targetTaskId: targetTaskIdG,
      targetTask: upgradedTaskRow,
      targetSteps: [
        {
          step_key: 'step_2',
          title: '华东区渠道复盘',
          status: 'READY',
          plan_version: 2,
          in_active_plan: true,
        },
      ],
      companyTasks: [
        upgradedTaskRow,
        {
          id: 'gggggggg-2222-4222-8222-222222222222',
          title: '全国季度渠道复盘专项任务',
          goal: '重复新建的任务',
          status: 'READY',
          plan_version: 1,
        },
      ],
    });
    expect(duplicateTaskRes.passed).toBe(false);
    expect(duplicateTaskRes.noDuplicateTasksCreated).toBe(false);

    // Negative 3b (F-005 Round 2): differently titled/worded extra product task created during Goal G -> REJECTED via baselineTaskIds
    const differentlyWordedExtraTaskRes = verifyGoalGRevisionState({
      targetTaskId: targetTaskIdG,
      baselineTaskIds: [targetTaskIdG],
      targetTask: upgradedTaskRow,
      targetSteps: [
        {
          step_key: 'step_2',
          title: '华东区渠道复盘',
          status: 'READY',
          plan_version: 2,
          in_active_plan: true,
        },
      ],
      companyTasks: [
        upgradedTaskRow,
        {
          id: 'gggggggg-3333-4333-8333-333333333333',
          title: '独立新建补充专项',
          goal: '另一项补充分析',
          status: 'READY',
          plan_version: 1,
        },
      ],
    });
    expect(differentlyWordedExtraTaskRes.passed).toBe(false);
    expect(differentlyWordedExtraTaskRes.noDuplicateTasksCreated).toBe(false);
    expect(
      differentlyWordedExtraTaskRes.checks.find((c) => c.name === 'no_duplicate_tasks_created')
        ?.passed,
    ).toBe(false);

    // Positive: active plan_version = 2 step '华东区渠道复盘' with strictly 1 matching task -> ACCEPTED
    const validGoalGDb = verifyGoalGRevisionState({
      targetTaskId: targetTaskIdG,
      baselineTaskIds: [targetTaskIdG, 'gggggggg-0000-4000-8000-000000000000'],
      targetTask: upgradedTaskRow,
      targetSteps: [
        {
          step_key: 'step_1',
          title: '汇总核心区域渠道转化基线',
          status: 'SUCCEEDED',
          plan_version: 1,
          in_active_plan: true,
        },
        {
          step_key: 'step_2',
          title: '华东区渠道复盘',
          status: 'READY',
          plan_version: 2,
          in_active_plan: true,
        },
      ],
      companyTasks: [
        upgradedTaskRow,
        {
          id: 'gggggggg-0000-4000-8000-000000000000',
          title: '历史基线无关任务',
          goal: '基线前已存在的任务',
          status: 'COMPLETED',
          plan_version: 1,
        },
      ],
    });
    expect(validGoalGDb.passed).toBe(true);
    expect(validGoalGDb.planUpgradedWithRequestedStep).toBe(true);
    expect(validGoalGDb.noDuplicateTasksCreated).toBe(true);
    expect(validGoalGDb.persistedPlanVersion).toBe(2);

    // Negative: pre-revision '方案 v1' task-detail snapshot -> REJECTED
    const preRevisionUiText = [
      `- Page URL: http://127.0.0.1:45678/#/tasks/${targetTaskIdG}`,
      '- main [ref=e1]:',
      '  - region "任务概况" [ref=e2]:',
      '    - heading "全国季度渠道复盘专项任务" [level=1] [ref=e3]',
      '    - generic [ref=e4]: 方案 v1',
      '    - generic [ref=e5]: 华东区渠道复盘',
    ].join('\n');
    expect(
      verifyGoalGPostRevisionUi({
        targetTaskId: targetTaskIdG,
        persistedPlanVersion: 2,
        boundPages: [makeBoundEntry('task-detail', `#/tasks/${targetTaskIdG}`, preRevisionUiText)],
      }).passed,
    ).toBe(false);

    // Positive: post-revision #/tasks/:id showing '方案 v2' + '华东区渠道复盘' -> ACCEPTED
    const postRevisionUiText = [
      `- Page URL: http://127.0.0.1:45678/#/tasks/${targetTaskIdG}`,
      '- main [ref=e1]:',
      '  - region "任务概况" [ref=e2]:',
      '    - heading "全国季度渠道复盘专项任务" [level=1] [ref=e3]',
      '    - generic [ref=e4]: 方案 v2',
      '  - region "动态执行时间线" [ref=e5]:',
      '    - listitem [ref=e6]: 华东区渠道复盘',
    ].join('\n');
    const postRevisionPass = verifyGoalGPostRevisionUi({
      targetTaskId: targetTaskIdG,
      persistedPlanVersion: 2,
      boundPages: [makeBoundEntry('task-detail', `#/tasks/${targetTaskIdG}`, postRevisionUiText)],
    });
    expect(postRevisionPass.passed).toBe(true);
    expect(postRevisionPass.matchedPageKey).toBe(`#/tasks/${targetTaskIdG}`);
  });

  it('requires an enabled interactive recovery control in main view plus bound #/ops/execution and #/ops/system for Goal E (F-006)', () => {
    const failedTaskId = 'eeeeeeee-1111-4111-8111-111111111111';
    const failureReason = '上游公开数据源暂时不可用，请检查配置后重新发起或调整范围。';

    const proseOnlyFailedSnapshot = [
      `- Page URL: http://127.0.0.1:45678/#/tasks/${failedTaskId}`,
      '- main [ref=e1]:',
      '  - region "任务概况" [ref=e2]:',
      '    - heading "外部数据源采集异常演练" [level=1] [ref=e3]',
      `    - paragraph [ref=e4]: ${failureReason}`,
      '    - button "返回" [ref=e5]',
    ].join('\n');

    const disabledRecoveryFailedSnapshot = [
      `- Page URL: http://127.0.0.1:45678/#/tasks/${failedTaskId}`,
      '- main [ref=e1]:',
      '  - region "任务概况" [ref=e2]:',
      `    - paragraph [ref=e4]: ${failureReason}`,
      '    - button "进入 AI 对话协作" [disabled] [ref=e5]',
    ].join('\n');

    const enabledRecoveryFailedSnapshot = [
      `- Page URL: http://127.0.0.1:45678/#/tasks/${failedTaskId}`,
      '- main [ref=e1]:',
      '  - region "任务概况" [ref=e2]:',
      `    - paragraph [ref=e4]: ${failureReason}`,
      '    - button "进入 AI 对话协作" [ref=e5] [cursor=pointer]',
    ].join('\n');

    // Direct control finder checks
    expect(findActionableRecoveryControlInMainView(proseOnlyFailedSnapshot)).toBeNull();
    expect(findActionableRecoveryControlInMainView(disabledRecoveryFailedSnapshot)).toBeNull();
    expect(findActionableRecoveryControlInMainView(enabledRecoveryFailedSnapshot)).toBe(
      'button "进入 AI 对话协作"',
    );

    const makeBoundEntry = (
      routeId: ObservedQaRouteId,
      pageKey: string,
      text: string,
    ): BoundPageWithText => ({
      page: {
        routeId,
        pageKey,
        hashRoute: pageKey,
        snapshotCallId: `snap-${routeId}`,
        screenshotCallId: `shot-${routeId}`,
        bindingConfidence: 'bracketed',
        contentVerified: true,
        matchedLandmark: 'heading "ok"',
      },
      text,
    });

    const tasksEntry = makeBoundEntry('tasks', '#/tasks', '- main:\n  - heading "我的任务"');
    const opsExecEntry = makeBoundEntry(
      'ops-execution',
      '#/ops/execution',
      '- main:\n  - heading "Execution & Runtime"',
    );
    const opsSysEntry = makeBoundEntry(
      'ops-system',
      '#/ops/system',
      '- main:\n  - heading "System Operations"',
    );
    const validFailedDetailEntry = makeBoundEntry(
      'task-detail',
      `#/tasks/${failedTaskId}`,
      enabledRecoveryFailedSnapshot,
    );

    // Negative 1: prose-only '重新发起' / '返回' button (no recovery button) -> REJECTED
    const proseRes = verifyGoalEUiEvidence({
      failedTaskId,
      failureReason,
      boundPages: [
        tasksEntry,
        makeBoundEntry('task-detail', `#/tasks/${failedTaskId}`, proseOnlyFailedSnapshot),
        opsExecEntry,
        opsSysEntry,
      ],
    });
    expect(proseRes.passed).toBe(false);
    expect(proseRes.matchedRecoveryControl).toBeNull();

    // Negative 2: disabled recovery button -> REJECTED
    const disabledRes = verifyGoalEUiEvidence({
      failedTaskId,
      failureReason,
      boundPages: [
        tasksEntry,
        makeBoundEntry('task-detail', `#/tasks/${failedTaskId}`, disabledRecoveryFailedSnapshot),
        opsExecEntry,
        opsSysEntry,
      ],
    });
    expect(disabledRes.passed).toBe(false);
    expect(disabledRes.matchedRecoveryControl).toBeNull();

    // Negative 3: missing #/ops/execution (even with #/ops/system present) -> REJECTED
    const missingExecRes = verifyGoalEUiEvidence({
      failedTaskId,
      failureReason,
      boundPages: [tasksEntry, validFailedDetailEntry, opsSysEntry],
    });
    expect(missingExecRes.passed).toBe(false);
    expect(missingExecRes.failureReasons.some((r) => r.includes('bound_ui_ops_execution_observed'))).toBe(
      true,
    );

    // Negative 4: missing #/ops/system (even with #/ops/execution present) -> REJECTED
    const missingSysRes = verifyGoalEUiEvidence({
      failedTaskId,
      failureReason,
      boundPages: [tasksEntry, validFailedDetailEntry, opsExecEntry],
    });
    expect(missingSysRes.passed).toBe(false);
    expect(missingSysRes.failureReasons.some((r) => r.includes('bound_ui_ops_system_observed'))).toBe(
      true,
    );

    // Positive: enabled recovery button + bound #/tasks + bound #/ops/execution + bound #/ops/system -> ACCEPTED
    const validGoalERes = verifyGoalEUiEvidence({
      failedTaskId,
      failureReason,
      boundPages: [tasksEntry, validFailedDetailEntry, opsExecEntry, opsSysEntry],
    });
    expect(validGoalERes.passed).toBe(true);
    expect(validGoalERes.matchedRecoveryControl).toBe('button "进入 AI 对话协作"');
    expect(validGoalERes.failureReasons).toEqual([]);
  });

  it('verifies real rendered operating data on #/ops/agents and #/ops/execution while rejecting heading-only placeholders and empty error panels for Goal D (F-007)', () => {
    const placeholderAgentsSnapshot = [
      '- Page URL: http://127.0.0.1:45678/#/ops/agents',
      '- banner [ref=e0]:',
      '  - heading "OPC Browser QA Co" [level=1]',
      '- main [ref=e1]:',
      '  - heading "智能体与组织架构" [level=1] [ref=e2]',
      '  - heading "部门与组织层级" [level=2] [ref=e3]',
      '  - button "一键安装 6 部门标准蓝图" [ref=e4]',
      '  - generic [ref=e5]: 0 个部门 · 暂无数据',
    ].join('\n');

    const errorAgentsSnapshot = [
      '- Page URL: http://127.0.0.1:45678/#/ops/agents',
      '- main [ref=e1]:',
      '  - heading "智能体与组织架构" [level=1] [ref=e2]',
      '  - alert [ref=e3]: Failed to fetch organization tree (500)',
    ].join('\n');

    const realAgentsSnapshot = [
      '- Page URL: http://127.0.0.1:45678/#/ops/agents',
      '- main [ref=e1]:',
      '  - heading "智能体与组织架构" [level=1] [ref=e2]',
      '  - generic [ref=e3]: Root Organization · ROOT · depth 0',
      '  - generic [ref=e4]: Coordinator QA · ACTIVE · 3 Agents',
    ].join('\n');

    const placeholderExecutionSnapshot = [
      '- Page URL: http://127.0.0.1:45678/#/ops/execution',
      '- main [ref=e1]:',
      '  - heading "Execution & Runtime" [level=1] [ref=e2]',
      '  - paragraph [ref=e3]: 并发配额、任务与步骤调度',
      '  - alert [ref=e4]: Loading runtime metrics failed (retries 0 / 3)',
    ].join('\n');

    const realExecutionQuotaSnapshot = [
      '- Page URL: http://127.0.0.1:45678/#/ops/execution',
      '- main [ref=e1]:',
      '  - heading "Execution & Runtime" [level=1] [ref=e2]',
      '  - generic [ref=e3]: Active Gateway Slots',
      '  - generic [ref=e4]: 0 / 4',
    ].join('\n');

    const realExecutionTasksSnapshot = [
      '- Page URL: http://127.0.0.1:45678/#/ops/execution',
      '- main [ref=e1]:',
      '  - heading "Execution & Runtime" [level=1] [ref=e2]',
      '  - heading "Tasks & Steps" [level=2] [ref=e3]',
      '  - generic [ref=e4]: 2 tasks',
    ].join('\n');

    // Direct predicate checks
    expect(hasRealOpsAgentsOperatingData(placeholderAgentsSnapshot)).toBe(false);
    expect(hasRealOpsAgentsOperatingData(errorAgentsSnapshot)).toBe(false);
    expect(hasRealOpsAgentsOperatingData(realAgentsSnapshot)).toBe(true);

    expect(hasRealOpsExecutionOperatingData(placeholderExecutionSnapshot)).toBe(false);
    expect(hasRealOpsExecutionOperatingData(realExecutionQuotaSnapshot)).toBe(true);
    expect(hasRealOpsExecutionOperatingData(realExecutionTasksSnapshot)).toBe(true);

    const makeBoundEntry = (
      routeId: ObservedQaRouteId,
      pageKey: string,
      text: string,
    ): BoundPageWithText => ({
      page: {
        routeId,
        pageKey,
        hashRoute: pageKey,
        snapshotCallId: `snap-${routeId}`,
        screenshotCallId: `shot-${routeId}`,
        bindingConfidence: 'bracketed',
        contentVerified: true,
        matchedLandmark: 'heading "ok"',
      },
      text,
    });

    const modelsEntry = makeBoundEntry(
      'ops-models',
      '#/ops/models',
      '- main:\n  - heading "模型与智能路由"',
    );
    const memoryEntry = makeBoundEntry(
      'ops-memory',
      '#/ops/memory',
      '- main:\n  - heading "Memory & RAG"',
    );

    // Negative: heading-only / error captures on #/ops/agents and #/ops/execution -> REJECTED
    const rejectedGoalD = verifyGoalDUiEvidence({
      boundPages: [
        makeBoundEntry('ops-agents', '#/ops/agents', placeholderAgentsSnapshot),
        makeBoundEntry('ops-execution', '#/ops/execution', placeholderExecutionSnapshot),
        modelsEntry,
        memoryEntry,
      ],
    });
    expect(rejectedGoalD.passed).toBe(false);
    expect(rejectedGoalD.opsAgents.passed).toBe(false);
    expect(rejectedGoalD.opsExecution.passed).toBe(false);

    // Positive 1: real org/agent data + Active Gateway Slots 0 / 4 -> ACCEPTED
    const acceptedGoalDQuota = verifyGoalDUiEvidence({
      boundPages: [
        makeBoundEntry('ops-agents', '#/ops/agents', realAgentsSnapshot),
        makeBoundEntry('ops-execution', '#/ops/execution', realExecutionQuotaSnapshot),
        modelsEntry,
        memoryEntry,
      ],
    });
    expect(acceptedGoalDQuota.passed).toBe(true);
    expect(acceptedGoalDQuota.opsAgents.passed).toBe(true);
    expect(acceptedGoalDQuota.opsExecution.passed).toBe(true);
    expect(acceptedGoalDQuota.opsModelsObserved).toBe(true);
    expect(acceptedGoalDQuota.opsMemoryObserved).toBe(true);

    // Positive 2: real org/agent data + Tasks & Steps 2 tasks -> ACCEPTED
    const acceptedGoalDTasks = verifyGoalDUiEvidence({
      boundPages: [
        makeBoundEntry('ops-agents', '#/ops/agents', realAgentsSnapshot),
        makeBoundEntry('ops-execution', '#/ops/execution', realExecutionTasksSnapshot),
        modelsEntry,
        memoryEntry,
      ],
    });
    expect(acceptedGoalDTasks.passed).toBe(true);
  });

  it('requires distinctive artifact body excerpts (excluding task/step title repeats) in Goal A bound UI evidence and passes real archived Goal A/G traces (F-010, F-005)', async () => {
    const createdTaskId = 'a94eef06-2986-410d-997e-d815dd62dd2b';
    const artifactMarkdown = [
      '# AI 竞品深度调研报告',
      '',
      '## 1. 竞品核心对比',
      '- **竞品 A（对话助手型）**：上手快，但缺少长任务状态机与人工审批控制。',
      '- **竞品 B（多智能体编排型）**：支持多 Agent 协作，但权限隔离与成本治理薄弱。',
      '- **竞品 C（企业工作流型）**：治理完善，但普通业务负责人配置成本高。',
      '',
      '## 2. 落地建议',
      '- 坚持「自然语言交办 -> 可视化进展 -> 受控审批 -> 成果验收」四步闭环。',
      '- 保持工作台与运维空间一致的中文信息架构与清晰下一步引导。',
    ].join('\n');

    const makeBoundEntry = (
      routeId: ObservedQaRouteId,
      pageKey: string,
      text: string,
    ): BoundPageWithText => ({
      page: {
        routeId,
        pageKey,
        hashRoute: pageKey,
        snapshotCallId: `snap-${routeId}`,
        screenshotCallId: `shot-${routeId}`,
        bindingConfidence: 'bracketed',
        contentVerified: true,
        matchedLandmark: 'heading "ok"',
      },
      text,
    });

    // Negative 1: task title equals artifact heading '# AI 竞品深度调研报告', bound #/tasks/<id> shows ONLY task title (no artifact body) -> REJECTED
    const titleOnlyTaskDetailSnapshot = [
      `- Page URL: http://127.0.0.1:53309/#/tasks/${createdTaskId}`,
      '- main [ref=e1]:',
      '  - region "任务概况" [ref=e2]:',
      '    - heading "AI 竞品深度调研报告" [level=1] [ref=e3]',
      '    - generic [ref=e4]: 等待验收',
      '  - region "动态执行时间线" [ref=e5]:',
      '    - heading "整理竞品分析报告" [level=4] [ref=e6]',
    ].join('\n');

    const rejectedTitleOnly = verifyGoalADeliverableUiEvidence({
      createdTaskId,
      createdTaskTitle: 'AI 竞品深度调研报告',
      createdStepTitles: ['整理竞品分析报告'],
      artifactMarkdown,
      boundPages: [
        makeBoundEntry('task-detail', `#/tasks/${createdTaskId}`, titleOnlyTaskDetailSnapshot),
      ],
    });
    expect(rejectedTitleOnly.passed).toBe(false);
    expect(rejectedTitleOnly.distinctiveArtifactLines).not.toContain('AI 竞品深度调研报告');

    // Negative 2: #/deliverables list card WITHOUT preview drawer (no artifact body rendered) -> REJECTED
    const deliverablesListOnlySnapshot = [
      '- Page URL: http://127.0.0.1:53309/#/deliverables',
      '- main [ref=e1]:',
      '  - heading "交付中心" [level=1] [ref=e2]',
      '  - region "交付成果列表" [ref=e3]:',
      '    - article [ref=e4]:',
      '      - heading "整理竞品分析报告" [level=4] [ref=e5]',
      '      - button "AI 竞品深度调研" [ref=e6]',
      '      - paragraph [ref=e7]: 已完成 3 家 AI 协作平台的竞品深度调研与对比建议。',
    ].join('\n');

    const rejectedListOnly = verifyGoalADeliverableUiEvidence({
      createdTaskId,
      createdTaskTitle: 'AI 竞品深度调研',
      createdStepTitles: ['整理竞品分析报告'],
      artifactMarkdown,
      boundPages: [
        makeBoundEntry('deliverables', '#/deliverables', deliverablesListOnlySnapshot),
      ],
    });
    expect(rejectedListOnly.passed).toBe(false);

    // Positive 1: #/deliverables WITH preview dialog showing artifact body (matching live-campaign-after/goal-A) -> ACCEPTED
    const deliverablesPreviewSnapshot = [
      '- Page URL: http://127.0.0.1:53309/#/deliverables',
      '- generic [ref=f1e1]:',
      '  - generic [ref=f1e12]:',
      '    - main [ref=f1e109]:',
      '      - heading "交付中心" [level=1] [ref=f1e726]',
      '      - button "AI 竞品深度调研" [ref=f1e796]',
      '  - dialog "整理竞品分析报告" [ref=f1e818]:',
      '    - paragraph [ref=f1e822]: AI 竞品深度调研 / 整理竞品分析报告',
      '    - region "文件预览：整理竞品分析报告" [ref=f1e829]:',
      '      - heading "AI 竞品深度调研报告" [level=1] [ref=f1e841]',
      '      - heading "1. 竞品核心对比" [level=2] [ref=f1e842]',
      '      - list [ref=f1e843]:',
      '        - listitem [ref=f1e844]:',
      '          - strong [ref=f1e845]: 竞品 A（对话助手型）',
      '          - text: ：上手快，但缺少长任务状态机与人工审批控制。',
    ].join('\n');

    const acceptedDeliverablesPreview = verifyGoalADeliverableUiEvidence({
      createdTaskId,
      createdTaskTitle: 'AI 竞品深度调研',
      createdStepTitles: ['整理竞品分析报告'],
      artifactMarkdown,
      boundPages: [
        makeBoundEntry('deliverables', '#/deliverables', deliverablesPreviewSnapshot),
      ],
    });
    expect(acceptedDeliverablesPreview.passed).toBe(true);
    expect(acceptedDeliverablesPreview.matchedPageKey).toBe('#/deliverables');
    expect(acceptedDeliverablesPreview.matchedExcerpt).toContain('竞品核心对比');

    // Positive 2: #/tasks/<id> with inline artifact body excerpt (bold split across strong+text nodes) -> ACCEPTED
    const taskDetailBodyOnlyBoldSnapshot = [
      `- Page URL: http://127.0.0.1:53309/#/tasks/${createdTaskId}`,
      '- main [ref=f1e109]:',
      '  - region "任务概况" [ref=f1e513]:',
      '    - heading "AI 竞品深度调研报告" [level=1] [ref=f1e517]',
      '  - region "动态执行时间线" [ref=f1e588]:',
      '    - list [ref=f1e635]:',
      '      - listitem [ref=f1e636]:',
      '        - strong [ref=f1e637]: 竞品 A（对话助手型）',
      '        - text: ：上手快，但缺少长任务状态机与人工审批控制。',
    ].join('\n');

    const acceptedTaskDetailBold = verifyGoalADeliverableUiEvidence({
      createdTaskId,
      createdTaskTitle: 'AI 竞品深度调研报告',
      createdStepTitles: ['整理竞品分析报告'],
      artifactMarkdown:
        '# AI 竞品深度调研报告\n\n- **竞品 A（对话助手型）**：上手快，但缺少长任务状态机与人工审批控制。',
      boundPages: [
        makeBoundEntry('task-detail', `#/tasks/${createdTaskId}`, taskDetailBodyOnlyBoldSnapshot),
      ],
    });
    expect(acceptedTaskDetailBold.passed).toBe(true);
    expect(acceptedTaskDetailBold.matchedPageKey).toBe(`#/tasks/${createdTaskId}`);

    // F-010 Round 3: longer artifact line beginning with the complete task title MUST NOT match
    // title-only views (neither in `region "任务概况"` nor repeated as a bare label in timeline),
    // and MUST only pass when the non-title body tail is rendered inside a deliverable/preview region.
    const prefixOverlapTaskId = 'f010f010-1111-4111-8111-111111111111';
    const prefixOverlapTaskTitle = 'Quarterly competitive landscape';
    const prefixOverlapMarkdown = [
      '# Quarterly competitive landscape',
      '',
      'Quarterly competitive landscape compares three vendors.',
    ].join('\n');

    // Negative 3a: title-only task overview (`region "任务概况"`) -> REJECTED
    const titleOnlyPrefixOverviewSnapshot = [
      `- Page URL: http://127.0.0.1:53309/#/tasks/${prefixOverlapTaskId}`,
      '- main [ref=e1]:',
      '  - region "任务概况" [ref=e2]:',
      `    - heading "${prefixOverlapTaskTitle}" [level=1] [ref=e3]`,
      '    - generic [ref=e4]: 等待验收',
    ].join('\n');
    expect(
      verifyGoalADeliverableUiEvidence({
        createdTaskId: prefixOverlapTaskId,
        createdTaskTitle: prefixOverlapTaskTitle,
        artifactMarkdown: prefixOverlapMarkdown,
        boundPages: [
          makeBoundEntry(
            'task-detail',
            `#/tasks/${prefixOverlapTaskId}`,
            titleOnlyPrefixOverviewSnapshot,
          ),
        ],
      }).passed,
    ).toBe(false);

    // Negative 3b: bare task title repeated inside `region "动态执行时间线"` WITHOUT non-title tail -> REJECTED
    const titleRepeatedInTimelineSnapshot = [
      `- Page URL: http://127.0.0.1:53309/#/tasks/${prefixOverlapTaskId}`,
      '- main [ref=e1]:',
      '  - region "任务概况" [ref=e2]:',
      `    - heading "${prefixOverlapTaskTitle}" [level=1] [ref=e3]`,
      '  - region "动态执行时间线" [ref=e5]:',
      `    - heading "${prefixOverlapTaskTitle}" [level=4] [ref=e6]`,
    ].join('\n');
    expect(
      verifyGoalADeliverableUiEvidence({
        createdTaskId: prefixOverlapTaskId,
        createdTaskTitle: prefixOverlapTaskTitle,
        artifactMarkdown: prefixOverlapMarkdown,
        boundPages: [
          makeBoundEntry(
            'task-detail',
            `#/tasks/${prefixOverlapTaskId}`,
            titleRepeatedInTimelineSnapshot,
          ),
        ],
      }).passed,
    ).toBe(false);

    // Negative 3c: full artifact sentence appearing ONLY inside `region "任务概况"` (e.g. task goal)
    // and NOT inside any deliverable row or preview region -> REJECTED
    const overviewOnlySentenceSnapshot = [
      `- Page URL: http://127.0.0.1:53309/#/tasks/${prefixOverlapTaskId}`,
      '- main [ref=e1]:',
      '  - region "任务概况" [ref=e2]:',
      `    - heading "${prefixOverlapTaskTitle}" [level=1] [ref=e3]`,
      '    - paragraph [ref=e4]: Quarterly competitive landscape compares three vendors.',
    ].join('\n');
    expect(
      verifyGoalADeliverableUiEvidence({
        createdTaskId: prefixOverlapTaskId,
        createdTaskTitle: prefixOverlapTaskTitle,
        artifactMarkdown: prefixOverlapMarkdown,
        boundPages: [
          makeBoundEntry(
            'task-detail',
            `#/tasks/${prefixOverlapTaskId}`,
            overviewOnlySentenceSnapshot,
          ),
        ],
      }).passed,
    ).toBe(false);

    // Negative 3d: `#/deliverables` where another task's article has the sentence while
    // `createdTaskTitle` only appears in `region "交付成果筛选"` combobox -> REJECTED
    const otherTaskDeliverableRowSnapshot = [
      '- Page URL: http://127.0.0.1:53309/#/deliverables',
      '- main [ref=e1]:',
      '  - region "交付成果筛选" [ref=e2]:',
      '    - combobox "所属任务" [ref=e3]:',
      `      - option "${prefixOverlapTaskTitle} · 等待验收"`,
      '  - region "交付成果列表" [ref=e4]:',
      '    - article [ref=e5]:',
      '      - button "Other unrelated task" [ref=e6]',
      '      - paragraph [ref=e7]: Quarterly competitive landscape compares three vendors.',
    ].join('\n');
    expect(
      verifyGoalADeliverableUiEvidence({
        createdTaskId: prefixOverlapTaskId,
        createdTaskTitle: prefixOverlapTaskTitle,
        artifactMarkdown: prefixOverlapMarkdown,
        boundPages: [
          makeBoundEntry('deliverables', '#/deliverables', otherTaskDeliverableRowSnapshot),
        ],
      }).passed,
    ).toBe(false);

    // Positive 3a: full artifact sentence rendered inside `#/tasks/<id>` `region "动态执行时间线"` -> ACCEPTED
    const prefixOverlapTimelineBodySnapshot = [
      `- Page URL: http://127.0.0.1:53309/#/tasks/${prefixOverlapTaskId}`,
      '- main [ref=e1]:',
      '  - region "任务概况" [ref=e2]:',
      `    - heading "${prefixOverlapTaskTitle}" [level=1] [ref=e3]`,
      '  - region "动态执行时间线" [ref=e5]:',
      '    - paragraph [ref=e6]: Quarterly competitive landscape compares three vendors.',
    ].join('\n');
    const acceptedPrefixOverlapTaskDetail = verifyGoalADeliverableUiEvidence({
      createdTaskId: prefixOverlapTaskId,
      createdTaskTitle: prefixOverlapTaskTitle,
      artifactMarkdown: prefixOverlapMarkdown,
      boundPages: [
        makeBoundEntry(
          'task-detail',
          `#/tasks/${prefixOverlapTaskId}`,
          prefixOverlapTimelineBodySnapshot,
        ),
      ],
    });
    expect(acceptedPrefixOverlapTaskDetail.passed).toBe(true);
    expect(acceptedPrefixOverlapTaskDetail.matchedExcerpt).toBe(
      'Quarterly competitive landscape compares three vendors.',
    );

    // Positive 3b: full artifact sentence rendered inside `#/deliverables` preview `dialog` -> ACCEPTED
    const prefixOverlapDialogSnapshot = [
      '- Page URL: http://127.0.0.1:53309/#/deliverables',
      '- main [ref=e1]:',
      '  - heading "交付中心" [level=1] [ref=e2]',
      '- dialog "Quarterly competitive landscape" [ref=e10]:',
      `  - paragraph [ref=e11]: ${prefixOverlapTaskTitle} / Vendor synthesis`,
      '  - region "文件预览：Vendor synthesis" [ref=e12]:',
      '    - paragraph [ref=e13]: Quarterly competitive landscape compares three vendors.',
    ].join('\n');
    const acceptedPrefixOverlapDialog = verifyGoalADeliverableUiEvidence({
      createdTaskId: prefixOverlapTaskId,
      createdTaskTitle: prefixOverlapTaskTitle,
      artifactMarkdown: prefixOverlapMarkdown,
      boundPages: [
        makeBoundEntry('deliverables', '#/deliverables', prefixOverlapDialogSnapshot),
      ],
    });
    expect(acceptedPrefixOverlapDialog.passed).toBe(true);
    expect(acceptedPrefixOverlapDialog.matchedPageKey).toBe('#/deliverables');

    // Positive 3c: full artifact sentence rendered inside task-owned `#/deliverables` `article` row -> ACCEPTED
    const ownedTaskDeliverableRowSnapshot = [
      '- Page URL: http://127.0.0.1:53309/#/deliverables',
      '- main [ref=e1]:',
      '  - region "交付成果列表" [ref=e4]:',
      '    - article [ref=e5]:',
      `      - button "${prefixOverlapTaskTitle}" [ref=e6]`,
      '      - paragraph [ref=e7]: Quarterly competitive landscape compares three vendors.',
    ].join('\n');
    expect(
      verifyGoalADeliverableUiEvidence({
        createdTaskId: prefixOverlapTaskId,
        createdTaskTitle: prefixOverlapTaskTitle,
        artifactMarkdown: prefixOverlapMarkdown,
        boundPages: [
          makeBoundEntry('deliverables', '#/deliverables', ownedTaskDeliverableRowSnapshot),
        ],
      }).passed,
    ).toBe(true);

    // Real archived trace verification: live-campaign-after Goal A & Goal G
    const goalATracePath = join(
      process.cwd(),
      'docs/evidence/batch5.3-autonomous-ux/live-campaign-after/goal-A/ai-browser-qa-trace.json',
    );
    const goalGTracePath = join(
      process.cwd(),
      'docs/evidence/batch5.3-autonomous-ux/live-campaign-after/goal-G/ai-browser-qa-trace.json',
    );
    if (existsSync(goalATracePath) && existsSync(goalGTracePath)) {
      const toBoundPagesFromTrace = (trace: {
        readonly observedPages: readonly ObservedVisitedPage[];
        readonly toolCalls: readonly RecordedMcpCallEntry[];
      }): readonly BoundPageWithText[] => {
        const textByCallId = new Map<string, string>();
        for (const call of trace.toolCalls) {
          textByCallId.set(
            call.callId,
            call.postScreenshotSnapshotText ?? call.preScreenshotSnapshotText ?? call.outputText,
          );
        }
        return trace.observedPages
          .filter((p) => p.screenshotCallId !== null && p.bindingConfidence !== 'unbound')
          .map((page) => ({
            page,
            text:
              (page.screenshotCallId !== null
                ? textByCallId.get(page.screenshotCallId)
                : undefined) ??
              textByCallId.get(page.snapshotCallId) ??
              '',
          }));
      };

      const goalATrace = JSON.parse(await readFile(goalATracePath, 'utf8')) as {
        readonly observedPages: readonly ObservedVisitedPage[];
        readonly toolCalls: readonly RecordedMcpCallEntry[];
      };
      const goalABoundPages = toBoundPagesFromTrace(goalATrace);
      // Verify BOTH #/tasks/<id> and #/deliverables preview from the real archived Goal A trace pass independently
      const archivedGoalATaskCheck = verifyGoalADeliverableUiEvidence({
        createdTaskId,
        createdTaskTitle: 'AI 竞品深度调研',
        createdStepTitles: ['整理竞品分析报告'],
        artifactMarkdown,
        boundPages: goalABoundPages.filter((e) => e.page.routeId === 'task-detail'),
      });
      expect(archivedGoalATaskCheck.passed).toBe(true);
      const archivedGoalADeliverablesCheck = verifyGoalADeliverableUiEvidence({
        createdTaskId,
        createdTaskTitle: 'AI 竞品深度调研',
        createdStepTitles: ['整理竞品分析报告'],
        artifactMarkdown,
        boundPages: goalABoundPages.filter((e) => e.page.routeId === 'deliverables'),
      });
      expect(archivedGoalADeliverablesCheck.passed).toBe(true);

      const goalGTrace = JSON.parse(await readFile(goalGTracePath, 'utf8')) as {
        readonly observedPages: readonly ObservedVisitedPage[];
        readonly toolCalls: readonly RecordedMcpCallEntry[];
      };
      const goalGBoundPages = toBoundPagesFromTrace(goalGTrace);
      const archivedGoalGTargetId = 'f88fc1c7-dc77-4d49-bf44-99da64e9154b';
      const archivedGoalGTask = {
        id: archivedGoalGTargetId,
        title: '全国季度渠道复盘专项任务',
        goal: '在原季度渠道复盘基础上补充华东区渠道复盘与区域增长策略建议',
        status: 'VERIFYING',
        plan_version: 2,
      };
      const archivedGoalGCheck = verifyGoalGStateAndUi({
        targetTaskId: archivedGoalGTargetId,
        baselineTaskIds: [archivedGoalGTargetId],
        baselinePlanVersion: 1,
        targetTask: archivedGoalGTask,
        targetSteps: [
          {
            step_key: 'step_1',
            title: '汇总核心区域渠道转化基线',
            status: 'VERIFYING',
            plan_version: 1,
            in_active_plan: true,
          },
          {
            step_key: 'v2-step-1',
            title: '华东区渠道复盘',
            status: 'VERIFYING',
            plan_version: 2,
            in_active_plan: true,
          },
        ],
        companyTasks: [archivedGoalGTask],
        boundPages: goalGBoundPages,
      });
      expect(archivedGoalGCheck.passed).toBe(true);

      // Verify all archived live-campaign-after findings match their bound screenshots under F-003 strict canonical matching
      const campaignAfterDir = join(
        process.cwd(),
        'docs/evidence/batch5.3-autonomous-ux/live-campaign-after',
      );
      const goalDirs = (await readdir(campaignAfterDir)).sort();
      let archivedFindingsChecked = 0;
      for (const goalDir of goalDirs) {
        const tracePath = join(campaignAfterDir, goalDir, 'ai-browser-qa-trace.json');
        if (!existsSync(tracePath)) {
          continue;
        }
        const trace = JSON.parse(await readFile(tracePath, 'utf8')) as {
          readonly observedPages?: readonly ObservedVisitedPage[];
          readonly findings?: readonly {
            readonly page: string;
            readonly screenshotCallId?: string | null;
            readonly screenshotPath?: string | null;
            readonly viewport?: string;
          }[];
        };
        const obsByShot = new Map<string, ObservedVisitedPage>();
        for (const page of trace.observedPages ?? []) {
          if (page.screenshotCallId !== null) {
            obsByShot.set(page.screenshotCallId, page);
          }
        }
        for (const finding of trace.findings ?? []) {
          const shotId = finding.screenshotCallId ?? '';
          const obs = obsByShot.get(shotId);
          expect(obs).toBeDefined();
          expect(obs?.bindingConfidence).not.toBe('unbound');
          const parsed = parseRouterFaithfulPageIdentity(obs?.url ?? obs?.pageKey ?? finding.page);
          const bound: BoundQaScreenshot = {
            callId: shotId,
            path: finding.screenshotPath ?? '',
            byteLength: 100,
            mimeType: 'image/png',
            url: obs?.url ?? '',
            hashRoute: obs?.hashRoute ?? parsed.hashRoute,
            pageKey: obs?.pageKey ?? parsed.pageKey,
            routeId: obs?.routeId ?? parsed.routeId,
            title: obs?.title ?? '',
            viewport: obs?.viewport ?? finding.viewport ?? '1440x900',
            snapshotCallId: obs?.snapshotCallId ?? '',
            mainContentHash: obs?.mainContentHash ?? '',
            bindingConfidence:
              obs?.bindingConfidence === 'single_sided' ? 'single_sided' : 'bracketed',
            contentVerified: true,
            matchedLandmark: obs?.matchedLandmark ?? null,
            snapshotText: '',
          };
          expect(doesFindingPageMatchBoundScreenshot(finding.page, bound)).toBe(true);
          archivedFindingsChecked += 1;
        }
      }
      expect(archivedFindingsChecked).toBe(31);
    }
  });

  it('flushes captured PNG screenshots and writes ai-browser-qa-partial-trace.json BEFORE throwing on post-harness billingUnresolved or spendCapExceeded (F-009)', async () => {
    const outDirUnresolved = await mkdtemp(join(tmpdir(), 'opc-qa-f009-partial-unresolved-'));
    const outDirSpendCap = await mkdtemp(join(tmpdir(), 'opc-qa-f009-partial-spendcap-'));
    const pngHeaderBytes = Buffer.from([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d,
    ]);

    const rawHostTmpArtifactPath = join(outDirUnresolved, 'leaked-trace-artifact.txt');
    const fileUrlHostTmpArtifactPath = pathToFileURL(rawHostTmpArtifactPath).href;
    const sampleCalls: readonly RecordedMcpCallEntry[] = [
      {
        callId: 'call-shot-partial-1',
        toolName: 'mcp.qa_browser.browser_take_screenshot',
        arguments: {
          outputFile: rawHostTmpArtifactPath,
        },
        durationMs: 42,
        outerIsError: false,
        remoteIsError: false,
        rejectedByPolicy: false,
        thrownError: null,
        outputText: `[image: image/png] saved=${rawHostTmpArtifactPath} url=${fileUrlHostTmpArtifactPath}`,
        capturedImageCount: 1,
      },
    ];

    try {
      // 1. billingUnresolved triggers post-harness -> flushes PNG & writes partial trace BEFORE throwing
      const unresolvedShotPath = join(
        outDirUnresolved,
        'ai-qa-screenshots',
        'qa-shot-01-partial.png',
      );
      let caughtUnresolved: unknown;
      try {
        await enforcePostHarnessMeteringOrPersistPartialEvidence({
          outputDir: outDirUnresolved,
          mode: 'live-multimodal',
          modelId: 'codex/gpt-6.2-sol',
          goalId: 'A',
          harnessStatus: 'SUBMITTED_FOR_VERIFICATION',
          effectiveMaxBudgetMicroUsd: 500_000n,
          meteredLiveGateway: {
            spendCapExceeded: false,
            billingUnresolved: true,
            settledSpendMicroUsd: 120_000n,
            reservedInFlightMicroUsd: 80_000n,
            getSpendCapExceededReason: () => null,
          },
          flushCapturedScreenshots: async () => {
            await mkdir(join(outDirUnresolved, 'ai-qa-screenshots'), { recursive: true });
            await writeFile(unresolvedShotPath, pngHeaderBytes);
            return [
              {
                callId: 'call-shot-partial-1',
                path: unresolvedShotPath,
                byteLength: pngHeaderBytes.byteLength,
                mimeType: 'image/png',
              },
            ];
          },
          recordedCalls: sampleCalls,
        });
      } catch (err) {
        caughtUnresolved = err;
      }

      expect(caughtUnresolved).toMatchObject({
        name: 'OpcError',
        code: 'BUDGET_EXCEEDED',
      });
      expect(existsSync(unresolvedShotPath)).toBe(true);
      const flushedPng = await readFile(unresolvedShotPath);
      expect(flushedPng.subarray(0, 8).equals(pngHeaderBytes.subarray(0, 8))).toBe(true);

      const unresolvedTracePath = join(outDirUnresolved, 'ai-browser-qa-partial-trace.json');
      expect(existsSync(unresolvedTracePath)).toBe(true);
      const unresolvedTraceRaw = await readFile(unresolvedTracePath, 'utf8');
      const unresolvedTrace = JSON.parse(unresolvedTraceRaw) as {
        readonly goalId: string;
        readonly spendMicroUsd: string;
        readonly billingUnresolved: boolean;
        readonly spendCapExceeded: boolean;
        readonly haltReason: string;
        readonly savedScreenshots: readonly { readonly callId: string; readonly path: string }[];
        readonly toolCalls: readonly RecordedMcpCallEntry[];
      };
      expect(unresolvedTrace.goalId).toBe('A');
      expect(unresolvedTrace.spendMicroUsd).toBe('120000');
      expect(unresolvedTrace.billingUnresolved).toBe(true);
      expect(unresolvedTrace.spendCapExceeded).toBe(false);
      expect(unresolvedTrace.haltReason).toMatch(/unresolved provider billing/i);
      expect(unresolvedTrace.savedScreenshots).toEqual([
        expect.objectContaining({
          callId: 'call-shot-partial-1',
          path: 'ai-qa-screenshots/qa-shot-01-partial.png',
        }),
      ]);
      expect(unresolvedTrace.toolCalls).toHaveLength(1);
      expect(unresolvedTrace.toolCalls[0]?.callId).toBe('call-shot-partial-1');

      // Persisted partial trace file must redact BOTH raw host tmpdir paths and file:/// tmpdir URLs (A3:F-003)
      const normalizedHostTmp = tmpdir().replace(/[\\/]+$/, '');
      const portableHostTmp = toPortablePath(normalizedHostTmp);
      const fileUrlHostTmp = pathToFileURL(normalizedHostTmp).href.replace(/\/+$/, '');
      expect(unresolvedTraceRaw).not.toContain(normalizedHostTmp);
      expect(unresolvedTraceRaw).not.toContain(normalizedHostTmp.replaceAll('\\', '\\\\'));
      expect(unresolvedTraceRaw).not.toContain(portableHostTmp);
      expect(unresolvedTraceRaw).not.toContain(fileUrlHostTmp);
      expect(unresolvedTraceRaw).not.toContain(fileUrlHostTmp.toLowerCase());
      expect(unresolvedTrace.toolCalls[0]?.outputText).toContain('saved=<TMPDIR>');
      expect(unresolvedTrace.toolCalls[0]?.outputText).toContain('url=<TMPDIR>/');
      expect(unresolvedTrace.toolCalls[0]?.outputText).toContain('leaked-trace-artifact.txt');
      expect(String(unresolvedTrace.toolCalls[0]?.arguments['outputFile'] ?? '')).toMatch(
        /^<TMPDIR>[/\\].*leaked-trace-artifact\.txt$/,
      );

      // 2. spendCapExceeded triggers post-harness -> flushes PNG & writes partial trace BEFORE throwing
      const spendCapShotPath = join(outDirSpendCap, 'ai-qa-screenshots', 'qa-shot-01-cap.png');
      let caughtCap: unknown;
      try {
        await enforcePostHarnessMeteringOrPersistPartialEvidence({
          outputDir: outDirSpendCap,
          mode: 'live-multimodal',
          modelId: 'codex/gpt-6.2-sol',
          goalId: 'B',
          harnessStatus: 'SUBMITTED_FOR_VERIFICATION',
          effectiveMaxBudgetMicroUsd: 500_000n,
          meteredLiveGateway: {
            spendCapExceeded: true,
            billingUnresolved: false,
            settledSpendMicroUsd: 525_000n,
            reservedInFlightMicroUsd: 0n,
            getSpendCapExceededReason: () =>
              'Authoritative spend 525000 exceeded cap 500000 micro-USD',
          },
          flushCapturedScreenshots: async () => {
            await mkdir(join(outDirSpendCap, 'ai-qa-screenshots'), { recursive: true });
            await writeFile(spendCapShotPath, pngHeaderBytes);
            return [
              {
                callId: 'call-shot-partial-1',
                path: spendCapShotPath,
                byteLength: pngHeaderBytes.byteLength,
                mimeType: 'image/png',
              },
            ];
          },
          recordedCalls: sampleCalls,
        });
      } catch (err) {
        caughtCap = err;
      }
      expect(caughtCap).toMatchObject({
        name: 'OpcError',
        code: 'BUDGET_EXCEEDED',
      });
      expect(existsSync(spendCapShotPath)).toBe(true);
      const capTrace = JSON.parse(
        await readFile(join(outDirSpendCap, 'ai-browser-qa-partial-trace.json'), 'utf8'),
      ) as {
        readonly spendMicroUsd: string;
        readonly spendCapExceeded: boolean;
        readonly haltReason: string;
      };
      expect(capTrace.spendMicroUsd).toBe('525000');
      expect(capTrace.spendCapExceeded).toBe(true);
      expect(capTrace.haltReason).toContain('525000');

      // 3. Clean metered run -> no-op (no throw, no partial trace written)
      await expect(
        enforcePostHarnessMeteringOrPersistPartialEvidence({
          outputDir: outDirSpendCap,
          mode: 'live-multimodal',
          modelId: 'codex/gpt-6.2-sol',
          harnessStatus: 'SUBMITTED_FOR_VERIFICATION',
          effectiveMaxBudgetMicroUsd: 500_000n,
          meteredLiveGateway: {
            spendCapExceeded: false,
            billingUnresolved: false,
            settledSpendMicroUsd: 50_000n,
            reservedInFlightMicroUsd: 0n,
            getSpendCapExceededReason: () => null,
          },
          flushCapturedScreenshots: async () => [],
          recordedCalls: [],
        }),
      ).resolves.toBeUndefined();
    } finally {
      await rm(outDirUnresolved, { recursive: true, force: true }).catch(() => undefined);
      await rm(outDirSpendCap, { recursive: true, force: true }).catch(() => undefined);
    }
  });

  it('redacts raw and percent-encoded file:/// tmpdir URLs with spaces across Windows and POSIX roots while preserving relative screenshot paths (A3:F-003)', () => {
    const winTmpRoot = 'C:\\Users\\Test User\\Temp';
    const winSample = [
      'raw=C:\\Users\\Test User\\Temp\\opc-qa-1\\trace.json',
      'portable=C:/Users/Test User/Temp/opc-qa-1/trace.json',
      'urlUpper=file:///C:/Users/Test%20User/Temp/opc-qa-1/trace.json',
      'urlLower=file:///c:/Users/Test%20User/Temp/opc-qa-1/trace.json',
      'urlDirSlash=file:///C:/Users/Test%20User/Temp/',
      'urlDirBare=file:///C:/Users/Test%20User/Temp',
      'sibling=file:///C:/Users/Test%20User/Temp-other/keep.json',
      'rel=ai-qa-screenshots/qa-shot-01-partial.png',
    ].join('\n');

    const sanitizedWin = sanitizeTmpDirPaths(winSample, winTmpRoot);
    expect(sanitizedWin).toContain('raw=<TMPDIR>\\opc-qa-1\\trace.json');
    expect(sanitizedWin).toContain('portable=<TMPDIR>/opc-qa-1/trace.json');
    expect(sanitizedWin).toContain('urlUpper=<TMPDIR>/opc-qa-1/trace.json');
    expect(sanitizedWin).toContain('urlLower=<TMPDIR>/opc-qa-1/trace.json');
    expect(sanitizedWin).toContain('urlDirSlash=<TMPDIR>');
    expect(sanitizedWin).toContain('urlDirBare=<TMPDIR>');
    expect(sanitizedWin).not.toContain('file:///C:/Users/Test%20User/Temp/');
    expect(sanitizedWin).not.toContain('file:///c:/Users/Test%20User/Temp/');
    expect(sanitizedWin).not.toContain('C:\\Users\\Test User\\Temp\\');
    expect(sanitizedWin).toContain('sibling=file:///C:/Users/Test%20User/Temp-other/keep.json');
    expect(sanitizedWin).toContain('rel=ai-qa-screenshots/qa-shot-01-partial.png');

    const posixTmpRoot = '/var/folders/ab/My Temp Dir/T';
    const posixSample = [
      'raw=/var/folders/ab/My Temp Dir/T/opc-qa-2/trace.json',
      'url=file:///var/folders/ab/My%20Temp%20Dir/T/opc-qa-2/trace.json',
      'urlDir=file:///var/folders/ab/My%20Temp%20Dir/T/',
      'rel=ai-qa-screenshots/qa-shot-02-partial.png',
    ].join('\n');

    const sanitizedPosix = sanitizeTmpDirPaths(posixSample, posixTmpRoot);
    expect(sanitizedPosix).toContain('raw=<TMPDIR>/opc-qa-2/trace.json');
    expect(sanitizedPosix).toContain('url=<TMPDIR>/opc-qa-2/trace.json');
    expect(sanitizedPosix).toContain('urlDir=<TMPDIR>');
    expect(sanitizedPosix).not.toContain('file:///var/folders/ab/My%20Temp%20Dir/T');
    expect(sanitizedPosix).not.toContain('/var/folders/ab/My Temp Dir/T/');
    expect(sanitizedPosix).toContain('rel=ai-qa-screenshots/qa-shot-02-partial.png');
  });

  it('rejects malformed trailing route segments & entity-omitting claims while preserving valid aliases and Ops subtabs (Part B Session 2 F-001)', () => {
    const taskIdA = '11111111-1111-4111-8111-111111111111';
    const taskIdB = '22222222-2222-4222-8222-222222222222';
    const threadIdA = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const threadIdB = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

    const makeBound = (overrides: Partial<BoundQaScreenshot> & Pick<BoundQaScreenshot, 'pageKey' | 'hashRoute' | 'routeId'>): BoundQaScreenshot => ({
      callId: 'shot-f001',
      path: '/tmp/shot-f001.png',
      byteLength: 2048,
      mimeType: 'image/png',
      url: `http://127.0.0.1:45678/${overrides.pageKey}`,
      title: 'OPC OS',
      viewport: '1440x900',
      snapshotCallId: 'snap-f001',
      mainContentHash: 'hash-f001',
      bindingConfidence: 'bracketed',
      contentVerified: true,
      matchedLandmark: 'heading "Test"',
      snapshotText: '- main:\n  - heading "Test" [level=1]',
      ...overrides,
    });

    const boundTaskA = makeBound({
      pageKey: `#/tasks/${taskIdA}`,
      hashRoute: `#/tasks/${taskIdA}`,
      routeId: 'task-detail',
    });
    const boundTaskShortA = makeBound({
      pageKey: '#/tasks/task-a',
      hashRoute: '#/tasks/task-a',
      routeId: 'task-detail',
    });
    const boundThreadA = makeBound({
      pageKey: `#/conversations/${threadIdA}`,
      hashRoute: `#/conversations/${threadIdA}`,
      routeId: 'conversation-thread',
    });
    const boundThreadWithTaskA = makeBound({
      pageKey: `#/conversations/${threadIdA}?taskId=${taskIdA}`,
      hashRoute: `#/conversations/${threadIdA}`,
      routeId: 'conversation-thread',
    });
    const boundOpsGovernance = makeBound({
      pageKey: '#/ops/governance',
      hashRoute: '#/ops/governance',
      routeId: 'ops-governance',
    });
    const boundOpsGovernanceBudgets = makeBound({
      pageKey: '#/ops/governance?subTab=budgets',
      hashRoute: '#/ops/governance',
      routeId: 'ops-governance',
    });
    const boundOpsCapabilities = makeBound({
      pageKey: '#/ops/capabilities',
      hashRoute: '#/ops/capabilities',
      routeId: 'ops-capabilities',
    });
    const boundOpsExecution = makeBound({
      pageKey: '#/ops/execution',
      hashRoute: '#/ops/execution',
      routeId: 'ops-execution',
    });
    const boundApprovals = makeBound({
      pageKey: '#/approvals',
      hashRoute: '#/approvals',
      routeId: 'approvals',
    });
    const boundApprovalsHistory = makeBound({
      pageKey: '#/approvals?tab=history',
      hashRoute: '#/approvals',
      routeId: 'approvals',
    });
    const boundDeliverables = makeBound({
      pageKey: '#/deliverables',
      hashRoute: '#/deliverables',
      routeId: 'deliverables',
    });
    const boundDeliverablesScoped = makeBound({
      pageKey: `#/deliverables?taskId=${taskIdA}`,
      hashRoute: '#/deliverables',
      routeId: 'deliverables',
    });
    const boundSettings = makeBound({
      pageKey: '#/settings',
      hashRoute: '#/settings',
      routeId: 'settings',
    });
    const boundHome = makeBound({
      pageKey: '#/home',
      hashRoute: '#/home',
      routeId: 'home',
    });

    // 1. Trailing path segments and unexpected query parameters are rejected before normalization
    expect(hasValidCanonicalHashRouteShape(`#/tasks/${taskIdA}/${taskIdB}`)).toBe(false);
    expect(doesFindingPageMatchBoundScreenshot(`#/tasks/${taskIdA}/${taskIdB}`, boundTaskA)).toBe(
      false,
    );
    expect(doesFindingPageMatchBoundScreenshot('#/tasks/task-a/task-b', boundTaskShortA)).toBe(
      false,
    );
    expect(doesFindingPageMatchBoundScreenshot(`#/tasks/${taskIdA}/extra`, boundTaskA)).toBe(false);
    expect(
      doesFindingPageMatchBoundScreenshot(`#/tasks/${taskIdA}?extra=${taskIdB}`, boundTaskA),
    ).toBe(false);
    expect(
      doesFindingPageMatchBoundScreenshot(`#/conversations/${threadIdA}/extra`, boundThreadA),
    ).toBe(false);
    expect(
      doesFindingPageMatchBoundScreenshot(
        `#/conversations/${threadIdA}?threadId=${threadIdB}`,
        boundThreadA,
      ),
    ).toBe(false);
    expect(doesFindingPageMatchBoundScreenshot('#/ops/governance/extra', boundOpsGovernance)).toBe(
      false,
    );
    expect(
      doesFindingPageMatchBoundScreenshot('#/ops/governance?subTab=extra', boundOpsGovernance),
    ).toBe(false);
    expect(
      doesFindingPageMatchBoundScreenshot('#/ops/capabilities/foo/bar', boundOpsCapabilities),
    ).toBe(false);
    expect(
      doesFindingPageMatchBoundScreenshot('#/ops/capabilities/extra', boundOpsCapabilities),
    ).toBe(false);
    expect(doesFindingPageMatchBoundScreenshot('#/approvals/extra', boundApprovals)).toBe(false);
    expect(
      doesFindingPageMatchBoundScreenshot('#/approvals/history/extra', boundApprovalsHistory),
    ).toBe(false);
    expect(
      doesFindingPageMatchBoundScreenshot('#/approvals/extra?tab=history', boundApprovalsHistory),
    ).toBe(false);
    expect(doesFindingPageMatchBoundScreenshot('#/deliverables/extra', boundDeliverables)).toBe(
      false,
    );
    expect(doesFindingPageMatchBoundScreenshot('#/settings/extra', boundSettings)).toBe(false);
    expect(doesFindingPageMatchBoundScreenshot('#/home/extra', boundHome)).toBe(false);

    // 2. Valid Ops subtabs and supported router.tsx aliases continue to pass
    expect(
      doesFindingPageMatchBoundScreenshot('#/ops/governance/budgets', boundOpsGovernanceBudgets),
    ).toBe(true);
    expect(
      doesFindingPageMatchBoundScreenshot(
        '治理与安全 (#/ops/governance/budgets)',
        boundOpsGovernanceBudgets,
      ),
    ).toBe(true);
    expect(
      doesFindingPageMatchBoundScreenshot(
        '#/ops/governance?subTab=budgets',
        boundOpsGovernanceBudgets,
      ),
    ).toBe(true);
    expect(
      doesFindingPageMatchBoundScreenshot('#/ops/governance', boundOpsGovernanceBudgets),
    ).toBe(true);
    expect(doesFindingPageMatchBoundScreenshot('#/ops', boundOpsExecution)).toBe(true);
    expect(doesFindingPageMatchBoundScreenshot('#/', boundHome)).toBe(true);
    expect(doesFindingPageMatchBoundScreenshot('工作台首页 (#/)', boundHome)).toBe(true);
    expect(doesFindingPageMatchBoundScreenshot('#/approvals/history', boundApprovalsHistory)).toBe(
      true,
    );
    expect(
      doesFindingPageMatchBoundScreenshot(`#/conversations?threadId=${threadIdA}`, boundThreadA),
    ).toBe(true);
    expect(
      doesFindingPageMatchBoundScreenshot(`#/deliverables/${taskIdA}`, boundDeliverablesScoped),
    ).toBe(true);

    // 3. Entity-bearing query param (`taskId` / `threadId`) requires exact bound canonical pageKey
    //    in both explicit hash claims and label-only claims
    expect(doesFindingPageMatchBoundScreenshot('#/deliverables', boundDeliverablesScoped)).toBe(
      false,
    );
    expect(doesFindingPageMatchBoundScreenshot('交付中心', boundDeliverablesScoped)).toBe(false);
    expect(doesFindingPageMatchBoundScreenshot('Deliverables', boundDeliverablesScoped)).toBe(
      false,
    );
    expect(
      doesFindingPageMatchBoundScreenshot(`交付中心 ${taskIdA}`, boundDeliverablesScoped),
    ).toBe(false);
    expect(
      doesFindingPageMatchBoundScreenshot(
        `#/deliverables?taskId=${taskIdB}`,
        boundDeliverablesScoped,
      ),
    ).toBe(false);
    expect(
      doesFindingPageMatchBoundScreenshot(
        `#/deliverables?taskId=${taskIdA}&taskId=${taskIdB}`,
        boundDeliverablesScoped,
      ),
    ).toBe(false);
    expect(
      doesFindingPageMatchBoundScreenshot(
        `#/deliverables/${taskIdA}/extra`,
        boundDeliverablesScoped,
      ),
    ).toBe(false);

    // 4. Prototype-property Ops categories never throw and fail closed, and explicit default
    //    query filters (`#/tasks?filter=all`, `#/approvals?tab=actions`) require canonical
    //    `bound.pageKey` equality rather than matching a differently filtered capture
    for (const protoClaim of [
      '#/ops/constructor',
      '#/ops/constructor/foo',
      '#/ops/toString?subTab=overview',
      '#/ops/valueOf',
      '#/ops/__proto__/bar',
    ]) {
      expect(() => hasValidCanonicalHashRouteShape(protoClaim)).not.toThrow();
      expect(hasValidCanonicalHashRouteShape(protoClaim)).toBe(false);
      expect(() => doesFindingPageMatchBoundScreenshot(protoClaim, boundOpsExecution)).not.toThrow();
      expect(doesFindingPageMatchBoundScreenshot(protoClaim, boundOpsExecution)).toBe(false);
    }

    const boundTasksAll: BoundQaScreenshot = {
      ...boundHome,
      url: 'http://127.0.0.1:45678/#/tasks',
      hashRoute: '#/tasks',
      pageKey: '#/tasks',
      routeId: 'tasks',
    };
    const boundTasksFailed: BoundQaScreenshot = {
      ...boundHome,
      url: 'http://127.0.0.1:45678/#/tasks?filter=failed',
      hashRoute: '#/tasks',
      pageKey: '#/tasks?filter=failed',
      routeId: 'tasks',
    };
    expect(doesFindingPageMatchBoundScreenshot('#/tasks?filter=all', boundTasksFailed)).toBe(false);
    expect(
      doesFindingPageMatchBoundScreenshot('我的任务 (#/tasks?filter=all)', boundTasksFailed),
    ).toBe(false);
    expect(doesFindingPageMatchBoundScreenshot('#/tasks?filter=all', boundTasksAll)).toBe(true);
    expect(
      doesFindingPageMatchBoundScreenshot('#/approvals?tab=actions', boundApprovalsHistory),
    ).toBe(false);
    expect(
      doesFindingPageMatchBoundScreenshot(
        `#/deliverables?taskId=${taskIdA}`,
        boundDeliverablesScoped,
      ),
    ).toBe(true);
    expect(
      doesFindingPageMatchBoundScreenshot(
        `交付中心 (#/deliverables?taskId=${taskIdA})`,
        boundDeliverablesScoped,
      ),
    ).toBe(true);

    // Concrete thread carrying additional `?taskId=...` also rejects omitted taskId
    expect(
      doesFindingPageMatchBoundScreenshot(`#/conversations/${threadIdA}`, boundThreadWithTaskA),
    ).toBe(false);
    expect(
      doesFindingPageMatchBoundScreenshot(
        `Conversation Thread ${threadIdA}`,
        boundThreadWithTaskA,
      ),
    ).toBe(false);
    expect(
      doesFindingPageMatchBoundScreenshot(
        `#/conversations/${threadIdA}?taskId=${taskIdA}`,
        boundThreadWithTaskA,
      ),
    ).toBe(true);
    expect(
      doesFindingPageMatchBoundScreenshot(
        `Conversation Thread (#/conversations/${threadIdA}?taskId=${taskIdA})`,
        boundThreadWithTaskA,
      ),
    ).toBe(true);
  });

  it('fingerprints full pre/post probes before 32,000-char truncation, detects open-dialog drift outside main, and binds verified post-probe text (Part B Session 2 F-002)', async () => {
    const qaServerId = 'qa_browser';
    const fixtureOrigin = 'http://127.0.0.1:41234';
    const paddingBody = 'A'.repeat(33_000);

    const buildLongMainSnapshot = (tailMarker: string): string =>
      [
        '- Page URL: http://127.0.0.1:41234/#/deliverables',
        '- Page Title: OPC OS',
        '- main [ref=e1]:',
        '  - heading "交付中心" [level=1] [ref=e2]',
        `  - paragraph [ref=e3]: ${paddingBody}`,
        `  - paragraph [ref=e4]: ${tailMarker}`,
      ].join('\n');

    // 1. Drift past 32,000 characters inside `main` MUST be caught by full-probe content hashes
    let driftProbeCount = 0;
    const driftDelegate: McpGatewayPort = {
      listTools: async () => buildCanonicalFakeTools(qaServerId),
      callTool: async (req) => {
        if (req.toolName === `mcp.${qaServerId}.browser_snapshot`) {
          driftProbeCount += 1;
          const text =
            driftProbeCount === 1
              ? buildLongMainSnapshot('TAIL_BEFORE_DRIFT')
              : buildLongMainSnapshot('TAIL_AFTER_DRIFT');
          return {
            callId: req.callId,
            toolName: req.toolName,
            output: { text, isError: false, contentCount: 1 },
            isError: false,
            durationMs: 1,
            costMicroUsd: nonNegativeMicroUsd(0n),
          };
        }
        return {
          callId: req.callId,
          toolName: req.toolName,
          output: { text: '[image: image/png]', isError: false, contentCount: 1 },
          isError: false,
          durationMs: 1,
          costMicroUsd: nonNegativeMicroUsd(0n),
        };
      },
    };

    const driftRecorder = new RecordingMcpGateway({
      delegate: driftDelegate,
      qaServerId,
      fixtureOrigin,
    });
    await driftRecorder.callTool({
      callId: 'shot-long-drift',
      toolName: `mcp.${qaServerId}.browser_take_screenshot`,
      arguments: {},
    });
    const driftRecords = driftRecorder.getRecords();
    expect(driftRecords).toHaveLength(1);
    const driftEntry = driftRecords[0]!;
    // Recorded probe texts are identically truncated at 32,000 chars...
    expect(driftEntry.preScreenshotSnapshotText?.length).toBe(32_000);
    expect(driftEntry.postScreenshotSnapshotText?.length).toBe(32_000);
    expect(driftEntry.preScreenshotSnapshotText).toBe(driftEntry.postScreenshotSnapshotText);
    // ...yet their full-probe hashes diverge and correlation fails closed!
    expect(driftEntry.autoPreSnapshotContentHash).toBeDefined();
    expect(driftEntry.autoPostSnapshotContentHash).toBeDefined();
    expect(driftEntry.autoPreSnapshotContentHash).not.toBe(driftEntry.autoPostSnapshotContentHash);

    const driftCorr = correlateLiveObservedPagesAndScreenshots({
      recordedCalls: driftRecords,
      savedScreenshots: [
        {
          callId: 'shot-long-drift',
          path: '/tmp/shot-long-drift.png',
          byteLength: 2048,
          mimeType: 'image/png',
        },
      ],
      requireBracketedScreenshots: true,
    });
    expect(driftCorr.boundScreenshotsByCallId.size).toBe(0);
    expect(driftCorr.ambiguousScreenshotCallIds).toEqual(['shot-long-drift']);

    // Stable >32,000 char probes produce identical full-probe hashes and bind cleanly
    const stableDelegate: McpGatewayPort = {
      listTools: async () => buildCanonicalFakeTools(qaServerId),
      callTool: async (req) => {
        if (req.toolName === `mcp.${qaServerId}.browser_snapshot`) {
          return {
            callId: req.callId,
            toolName: req.toolName,
            output: {
              text: buildLongMainSnapshot('TAIL_STABLE_EXACT'),
              isError: false,
              contentCount: 1,
            },
            isError: false,
            durationMs: 1,
            costMicroUsd: nonNegativeMicroUsd(0n),
          };
        }
        return {
          callId: req.callId,
          toolName: req.toolName,
          output: { text: '[image: image/png]', isError: false, contentCount: 1 },
          isError: false,
          durationMs: 1,
          costMicroUsd: nonNegativeMicroUsd(0n),
        };
      },
    };
    const stableRecorder = new RecordingMcpGateway({
      delegate: stableDelegate,
      qaServerId,
      fixtureOrigin,
    });
    await stableRecorder.callTool({
      callId: 'shot-long-stable',
      toolName: `mcp.${qaServerId}.browser_take_screenshot`,
      arguments: {},
    });
    const stableCorr = correlateLiveObservedPagesAndScreenshots({
      recordedCalls: stableRecorder.getRecords(),
      savedScreenshots: [
        {
          callId: 'shot-long-stable',
          path: '/tmp/shot-long-stable.png',
          byteLength: 2048,
          mimeType: 'image/png',
        },
      ],
      requireBracketedScreenshots: true,
    });
    expect(stableCorr.ambiguousScreenshotCallIds).toEqual([]);
    expect(stableCorr.boundScreenshotsByCallId.has('shot-long-stable')).toBe(true);

    // 2. Drift inside an open `dialog` outside `main` MUST change hash and reject as drifted
    const buildDialogSnapshot = (dialogBody: string, refSuffix: string): string =>
      [
        '- Page URL: http://127.0.0.1:41234/#/deliverables',
        '- Page Title: OPC OS',
        `- generic [ref=g${refSuffix}]:`,
        `  - main [ref=m${refSuffix}]:`,
        `    - heading "交付中心" [level=1] [ref=h${refSuffix}]`,
        `  - dialog "文件预览：季度渠道复盘交付任务" [ref=d${refSuffix}]:`,
        `    - heading "成果预览：季度渠道复盘交付任务" [level=2] [ref=dh${refSuffix}]`,
        `    - paragraph [ref=dp${refSuffix}]: ${dialogBody}`,
      ].join('\n');

    const dialogBefore = buildDialogSnapshot('预览加载中...', '1');
    const dialogAfter = buildDialogSnapshot('交付正文：华东区转化率环比提升 18.4%', '2');
    const dialogAfterRefChurn = buildDialogSnapshot('交付正文：华东区转化率环比提升 18.4%', '99');
    const mainOnlySnapshot = [
      '- Page URL: http://127.0.0.1:41234/#/deliverables',
      '- Page Title: OPC OS',
      '- generic [ref=g1]:',
      '  - main [ref=m1]:',
      '    - heading "交付中心" [level=1] [ref=h1]',
    ].join('\n');

    expect(computeNormalizedMainContentHash(dialogBefore)).not.toBe(
      computeNormalizedMainContentHash(dialogAfter),
    );
    expect(computeNormalizedMainContentHash(mainOnlySnapshot)).not.toBe(
      computeNormalizedMainContentHash(dialogAfter),
    );
    expect(computeNormalizedMainContentHash(dialogAfter)).toBe(
      computeNormalizedMainContentHash(dialogAfterRefChurn),
    );

    const makeCall = (
      callId: string,
      remote: string,
      extra: Partial<RecordedMcpCallEntry> = {},
    ): RecordedMcpCallEntry => ({
      callId,
      toolName: `mcp.${qaServerId}.${remote}`,
      arguments: {},
      durationMs: 10,
      outerIsError: false,
      remoteIsError: false,
      rejectedByPolicy: false,
      thrownError: null,
      outputText: '',
      capturedImageCount: remote === 'browser_take_screenshot' ? 1 : 0,
      ...extra,
    });

    const dialogDriftCorr = correlateLiveObservedPagesAndScreenshots({
      recordedCalls: [
        makeCall('shot-dialog-drift', 'browser_take_screenshot', {
          autoBracketAttempted: true,
          preScreenshotSnapshotText: dialogBefore,
          postScreenshotSnapshotText: dialogAfter,
        }),
      ],
      savedScreenshots: [
        {
          callId: 'shot-dialog-drift',
          path: '/tmp/shot-dialog-drift.png',
          byteLength: 2048,
          mimeType: 'image/png',
        },
      ],
      requireBracketedScreenshots: true,
    });
    expect(dialogDriftCorr.boundScreenshotsByCallId.size).toBe(0);
    expect(dialogDriftCorr.ambiguousScreenshotCallIds).toEqual(['shot-dialog-drift']);

    // 3. When earlier explicit snapshot has `main` only (no dialog) and auto-bracketed screenshot
    //    has a stable open `dialog`, correlation binds using the verified post-probe text
    //    (including dialog) and does NOT substitute the earlier explicit snapshot.
    const dialogStableCorr = correlateLiveObservedPagesAndScreenshots({
      recordedCalls: [
        makeCall('snap-main-only', 'browser_snapshot', { outputText: mainOnlySnapshot }),
        makeCall('shot-with-dialog', 'browser_take_screenshot', {
          autoBracketAttempted: true,
          preScreenshotSnapshotText: dialogAfter,
          postScreenshotSnapshotText: dialogAfterRefChurn,
        }),
      ],
      savedScreenshots: [
        {
          callId: 'shot-with-dialog',
          path: '/tmp/shot-with-dialog.png',
          byteLength: 2048,
          mimeType: 'image/png',
        },
      ],
      requireBracketedScreenshots: true,
    });
    const boundDialogShot = dialogStableCorr.boundScreenshotsByCallId.get('shot-with-dialog');
    expect(boundDialogShot).toBeDefined();
    expect(boundDialogShot?.snapshotCallId).toBe('shot-with-dialog');
    expect(boundDialogShot?.snapshotText).toBe(dialogAfterRefChurn);
    expect(boundDialogShot?.snapshotText).toContain('dialog "文件预览：季度渠道复盘交付任务"');
    expect(boundDialogShot?.snapshotText).toContain('华东区转化率环比提升 18.4%');
    // The earlier main-only snapshot MUST remain unbound (never substituted for the dialog capture)
    const earlierMainPage = dialogStableCorr.observedPages.find(
      (p) => p.snapshotCallId === 'snap-main-only',
    );
    expect(earlierMainPage?.screenshotCallId).toBeNull();
    expect(earlierMainPage?.bindingConfidence).toBe('unbound');

    // Even when an earlier explicit snapshot matches the exact same hash (volatile ref diff only),
    // the bound screenshot still exposes the verified post-probe text rather than the earlier text.
    const sameHashPostProbeCorr = correlateLiveObservedPagesAndScreenshots({
      recordedCalls: [
        makeCall('snap-earlier-ref', 'browser_snapshot', { outputText: dialogAfter }),
        makeCall('shot-paired-post', 'browser_take_screenshot', {
          autoBracketAttempted: true,
          preScreenshotSnapshotText: dialogAfter,
          postScreenshotSnapshotText: dialogAfterRefChurn,
        }),
      ],
      savedScreenshots: [
        {
          callId: 'shot-paired-post',
          path: '/tmp/shot-paired-post.png',
          byteLength: 2048,
          mimeType: 'image/png',
        },
      ],
      requireBracketedScreenshots: true,
    });
    expect(sameHashPostProbeCorr.boundScreenshotsByCallId.get('shot-paired-post')?.snapshotText).toBe(
      dialogAfterRefChurn,
    );

    // Goal verifier fed correlated bound pages receives the verified post-probe dialog text
    const boundPagesForGoalVerifier: BoundPageWithText[] = dialogStableCorr.observedPages
      .filter((p) => p.screenshotCallId !== null && p.bindingConfidence !== 'unbound')
      .map((p) => ({
        page: p,
        text: dialogStableCorr.boundScreenshotsByCallId.get(p.screenshotCallId!)?.snapshotText ?? '',
      }));
    const goalAVerifiedFromDialog = verifyGoalADeliverableUiEvidence({
      createdTaskId: '33333333-3333-4333-8333-333333333333',
      createdTaskTitle: '季度渠道复盘交付任务',
      artifactMarkdown: '交付正文：华东区转化率环比提升 18.4%，重点渠道复购率显著增长。',
      boundPages: boundPagesForGoalVerifier,
    });
    expect(goalAVerifiedFromDialog.passed).toBe(true);
  });

  it('verifies Goal F rendered server entry connected status and both exact tools across all bound capabilities captures (Part B Session 2 F-003)', async () => {
    const makeCapabilitiesBoundPage = (
      callId: string,
      text: string,
    ): BoundPageWithText => ({
      page: {
        routeId: 'ops-capabilities',
        pageKey: '#/ops/capabilities',
        hashRoute: '#/ops/capabilities',
        viewport: '1440x900',
        snapshotCallId: `snap-${callId}`,
        screenshotCallId: `shot-${callId}`,
        bindingConfidence: 'bracketed',
        contentVerified: true,
        matchedLandmark: 'heading "能力注册表与外部 MCP（Capabilities & Skills）"',
        snapshotText: text,
      },
      text,
    });

    const preConnectFormCaptureText = [
      '- Page URL: http://127.0.0.1:54093/#/ops/capabilities',
      '- main [ref=f1e318]:',
      '  - heading "能力注册表与外部 MCP（Capabilities & Skills）" [level=2]',
      '  - heading "External MCP Connectors & Managed Browser" [level=2]',
      '  - generic:',
      '    - generic: Server ID *',
      '    - textbox "Server ID *" [ref=f1e378]: qa_test_mcp',
      '    - generic: Endpoint URL *',
      '    - textbox "Endpoint URL *" [ref=f1e436]: http://127.0.0.1:54086/mcp',
      '    - button "连接 HTTP MCP Server"',
      '  - generic:',
      '    - generic: Connected External MCP Servers',
      '    - generic:',
      '      - strong [ref=f1e400]: QA Hermetic Playwright MCP (qa_browser)',
      '      - generic [ref=f1e401]: (qa_browser)',
      '      - generic [ref=f1e402]: stdio',
      '      - generic [ref=f1e404]: connected',
      '      - generic [ref=f1e405]: 25 tools',
      '  - heading "Unified 8-Kind Capability & Skill Registry" [level=2]',
    ].join('\n');

    const postConnectConnectedBothToolsText = [
      '- Page URL: http://127.0.0.1:54093/#/ops/capabilities',
      '- main [ref=f1e318]:',
      '  - heading "能力注册表与外部 MCP（Capabilities & Skills）" [level=2]',
      '  - generic:',
      '    - generic: Connected External MCP Servers',
      '    - generic:',
      '      - strong [ref=f1e400]: QA Hermetic Playwright MCP (qa_browser)',
      '      - generic [ref=f1e401]: (qa_browser)',
      '      - generic [ref=f1e402]: stdio',
      '      - generic [ref=f1e404]: connected',
      '      - generic [ref=f1e405]: 25 tools',
      '    - generic:',
      '      - strong [ref=f1e445]: qa_test_mcp',
      '      - generic [ref=f1e446]: (qa_test_mcp)',
      '      - generic [ref=f1e447]: http',
      '      - generic [ref=f1e448]: connected',
      '      - generic [ref=f1e449]: 2 tools',
      '      - button "收起工具列表"',
      '      - button "断开连接"',
      '      - generic: "url: http://127.0.0.1:54086/mcp"',
      '      - generic: "connectedAt: 2026-12-08T20:06:54.938Z"',
      '      - table:',
      '        - rowgroup:',
      '          - row:',
      '            - cell "mcp.qa_test_mcp.qa_health_ping"',
      '            - cell "qa_health_ping"',
      '          - row:',
      '            - cell "mcp.qa_test_mcp.qa_list_sample_metrics"',
      '            - cell "qa_list_sample_metrics"',
      '  - heading "Unified 8-Kind Capability & Skill Registry" [level=2]',
    ].join('\n');

    const postConnectDisconnectedText = postConnectConnectedBothToolsText.replace(
      '- generic [ref=f1e448]: connected',
      '- generic [ref=f1e448]: disconnected',
    );

    const postConnectOnlyOneToolText = postConnectConnectedBothToolsText
      .replace('            - cell "mcp.qa_test_mcp.qa_list_sample_metrics"\n', '')
      .replace('            - cell "qa_list_sample_metrics"\n', '');

    // 1. Pre-connect form capture alone (serverId typed into form, only qa_browser connected) -> FAIL
    const preOnlyRes = verifyGoalFCapabilitiesUiEvidence({
      serverId: 'qa_test_mcp',
      boundPages: [makeCapabilitiesBoundPage('pre-form', preConnectFormCaptureText)],
    });
    expect(preOnlyRes.passed).toBe(false);
    expect(preOnlyRes.matchedPageKey).toBeNull();

    // 2. Pre-connect form capture FOLLOWED BY post-connect capture with connected + both tools -> PASS
    const preThenPostRes = verifyGoalFCapabilitiesUiEvidence({
      serverId: 'qa_test_mcp',
      boundPages: [
        makeCapabilitiesBoundPage('pre-form', preConnectFormCaptureText),
        makeCapabilitiesBoundPage('post-connect', postConnectConnectedBothToolsText),
      ],
    });
    expect(preThenPostRes.passed).toBe(true);
    expect(preThenPostRes.matchedPageKey).toBe('#/ops/capabilities');

    // 3. Post-connect capture showing target server as `disconnected` while `qa_browser` is `connected` -> FAIL
    const disconnectedRes = verifyGoalFCapabilitiesUiEvidence({
      serverId: 'qa_test_mcp',
      boundPages: [makeCapabilitiesBoundPage('disconnected', postConnectDisconnectedText)],
    });
    expect(disconnectedRes.passed).toBe(false);

    // 4. Post-connect capture showing target server `connected` with only 1 of the 2 required tools -> FAIL
    const oneToolOnlyRes = verifyGoalFCapabilitiesUiEvidence({
      serverId: 'qa_test_mcp',
      boundPages: [makeCapabilitiesBoundPage('one-tool', postConnectOnlyOneToolText)],
    });
    expect(oneToolOnlyRes.passed).toBe(false);
    expect(oneToolOnlyRes.detail).toContain('qa_list_sample_metrics');

    // 4b. Collapsed card whose display name mentions both tool names (and even "connected")
    //     without rendered tool table cells -> FAIL
    const collapsedSpoofDisplayNameText = [
      '- Page URL: http://127.0.0.1:54093/#/ops/capabilities',
      '- main [ref=e1]:',
      '  - heading "能力注册表与外部 MCP（Capabilities & Skills）" [level=2]',
      '  - generic: Connected External MCP Servers',
      '    - generic:',
      '      - strong [ref=f1e445]: qa_health_ping qa_list_sample_metrics connected',
      '      - generic [ref=f1e446]: (qa_test_mcp)',
      '      - generic [ref=f1e448]: connected',
      '      - generic: "url: http://127.0.0.1:54086/mcp"',
      '  - heading "Unified 8-Kind Capability & Skill Registry" [level=2]',
    ].join('\n');
    const collapsedSpoofRes = verifyGoalFCapabilitiesUiEvidence({
      serverId: 'qa_test_mcp',
      boundPages: [makeCapabilitiesBoundPage('collapsed-spoof', collapsedSpoofDisplayNameText)],
    });
    expect(collapsedSpoofRes.passed).toBe(false);
    expect(collapsedSpoofRes.detail).toContain('qa_health_ping');
    expect(collapsedSpoofRes.detail).toContain('qa_list_sample_metrics');

    // 4c. Card whose display name contains "connected" while actual status badge is "disconnected" -> FAIL
    const spoofedConnectedDisplayNameDisconnectedText = postConnectConnectedBothToolsText
      .replace(
        '- strong [ref=f1e445]: qa_test_mcp',
        '- strong [ref=f1e445]: qa_test_mcp connected',
      )
      .replace('- generic [ref=f1e448]: connected', '- generic [ref=f1e448]: disconnected');
    const spoofedStatusRes = verifyGoalFCapabilitiesUiEvidence({
      serverId: 'qa_test_mcp',
      boundPages: [
        makeCapabilitiesBoundPage('spoofed-status', spoofedConnectedDisplayNameDisconnectedText),
      ],
    });
    expect(spoofedStatusRes.passed).toBe(false);

    // 5. Real archived Goal F trace (collapsed capture 1:9 followed by expanded capture 1:14) -> PASS
    const goalFTracePath = join(
      process.cwd(),
      'docs/evidence/batch5.3-autonomous-ux/live-campaign-after/goal-F/ai-browser-qa-trace.json',
    );
    if (existsSync(goalFTracePath)) {
      const trace = JSON.parse(await readFile(goalFTracePath, 'utf8')) as {
        readonly observedPages?: readonly ObservedVisitedPage[];
        readonly toolCalls?: readonly RecordedMcpCallEntry[];
      };
      const postProbeByCallId = new Map<string, string>();
      for (const call of trace.toolCalls ?? []) {
        if (typeof call.postScreenshotSnapshotText === 'string' && call.postScreenshotSnapshotText.trim().length > 0) {
          postProbeByCallId.set(call.callId, call.postScreenshotSnapshotText);
        }
      }
      const archivedBoundPages: BoundPageWithText[] = (trace.observedPages ?? [])
        .filter((p) => p.screenshotCallId !== null && p.bindingConfidence !== 'unbound')
        .map((page) => {
          const text =
            (page.screenshotCallId !== null ? postProbeByCallId.get(page.screenshotCallId) : undefined) ??
            '';
          return { page, text };
        });
      const archivedRes = verifyGoalFCapabilitiesUiEvidence({
        serverId: 'qa_test_mcp',
        boundPages: archivedBoundPages,
      });
      expect(archivedRes.passed).toBe(true);
      expect(archivedRes.matchedPageKey).toBe('#/ops/capabilities');
    }
  });
});

describe('Batch 5.3.1 Track 2 — Independent Finding Review Gate (F-006/F-007), Goal Separation (F-009) & Deep Goals H-K', () => {
  const validPngBytes = Buffer.from([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
    0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
    0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
    0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4, 0x89,
  ]);

  const makeRecordedCall = (
    overrides: Partial<RecordedMcpCallEntry> & {
      readonly callId: string;
      readonly toolName: string;
    },
  ): RecordedMcpCallEntry => ({
    arguments: {},
    durationMs: 12,
    outerIsError: false,
    remoteIsError: false,
    rejectedByPolicy: false,
    thrownError: null,
    capturedImageCount: 0,
    outputText: '',
    ...overrides,
  });

  it('computes capture-time SHA-256 and propagates screenshotSha256 across correlation, ObservedVisitedPage, and observation ledger (F-006)', async () => {
    const tmpDir = await mkdtemp(join(tmpdir(), 'opc-qa-sha-ledger-'));
    try {
      const pngPath = join(tmpDir, 'qa-shot-01-models.png');
      await writeFile(pngPath, validPngBytes);
      const expectedSha = computePngSha256Hex(validPngBytes);
      expect(expectedSha).toMatch(/^[0-9a-f]{64}$/);

      const modelsSnap = [
        '- Page URL: http://127.0.0.1:4100/#/ops/models',
        '- Page Title: OPC OS',
        '- main [ref=e1]:',
        '  - heading "模型与路由（Models & Routing）" [level=2] [ref=e2]',
        '  - tab "Model Gateway Catalog" [selected] [ref=e3]',
        '  - cell "Quality / Latency" [ref=e4]',
      ].join('\n');

      const recordedCalls: RecordedMcpCallEntry[] = [
        makeRecordedCall({
          callId: 'snap-models-1',
          toolName: 'mcp.qa_browser.browser_snapshot',
          outputText: modelsSnap,
        }),
        makeRecordedCall({
          callId: 'shot-models-1',
          toolName: 'mcp.qa_browser.browser_take_screenshot',
          capturedImageCount: 1,
          preScreenshotSnapshotText: modelsSnap,
          postScreenshotSnapshotText: modelsSnap,
          autoPreSnapshotContentHash: computeNormalizedMainContentHash(modelsSnap),
          autoPostSnapshotContentHash: computeNormalizedMainContentHash(modelsSnap),
        }),
      ];

      const corr = correlateLiveObservedPagesAndScreenshots({
        recordedCalls,
        savedScreenshots: [
          {
            callId: 'shot-models-1',
            path: pngPath,
            byteLength: validPngBytes.byteLength,
            mimeType: 'image/png',
            sha256: expectedSha,
          },
        ],
        requireBracketedScreenshots: true,
      });

      const bound = corr.boundScreenshotsByCallId.get('shot-models-1');
      expect(bound).toBeDefined();
      expect(bound?.sha256).toBe(expectedSha);
      expect(bound?.snapshotCallId).toBe('snap-models-1');
      expect(corr.observedPages[0]?.screenshotSha256).toBe(expectedSha);

      const ledger = formatObservationLedgerForPrompt(corr);
      expect(ledger).toContain('screenshotCallId="shot-models-1"');
      expect(ledger).toContain('snapshotCallId="snap-models-1"');
      expect(ledger).toContain(`screenshotSha256="${expectedSha}"`);
      expect(ledger).toContain('page="#/ops/models"');
      expect(ledger).toContain('viewport="1440x900"');
    } finally {
      await rm(tmpDir, { recursive: true, force: true }).catch(() => undefined);
    }
  });

  it('independently audits findings per-finding: verifies valid static/interactive findings, rejects tampered PNG/binding/malformed candidates without aborting siblings, and blocks contradicted F-007 DR drill claims', async () => {
    const tmpDir = await mkdtemp(join(tmpdir(), 'opc-qa-review-gate-'));
    try {
      const systemPngPath = join(tmpDir, 'qa-shot-system.png');
      const capPngPath = join(tmpDir, 'qa-shot-cap.png');
      const tamperedPngPath = join(tmpDir, 'qa-shot-tampered.png');
      await writeFile(systemPngPath, validPngBytes);
      await writeFile(capPngPath, Buffer.concat([validPngBytes, Buffer.from([0x01, 0x02])]));
      await writeFile(tamperedPngPath, Buffer.concat([validPngBytes, Buffer.from([0xaa, 0xbb])]));

      const systemSha = computePngSha256Hex(await readFile(systemPngPath));
      const capSha = computePngSha256Hex(await readFile(capPngPath));
      const staleRecordedTamperedSha = computePngSha256Hex(validPngBytes);

      const systemSnap = [
        '- Page URL: http://127.0.0.1:4100/#/ops/system',
        '- Page Title: OPC OS',
        '- main [ref=e1]:',
        '  - heading "系统运维（System Operations）" [level=2] [ref=e2]',
        '  - tab "Replay & DR Reliability" [selected] [ref=e2b]',
        '  - paragraph [ref=e3]: No backups available (0 backups). Create a backup before executing DR drill.',
        '  - button "Execute DR Drill" [ref=e4] [disabled]',
        '  - button "Fence Old Site" [ref=e5]',
      ].join('\n');

      const capSnap = [
        '- Page URL: http://127.0.0.1:4100/#/ops/capabilities',
        '- Page Title: OPC OS',
        '- main [ref=e10]:',
        '  - heading "能力注册表与外部 MCP（Capabilities & Skills）" [level=2] [ref=e11]',
        '  - button "展开工具" [ref=e12]',
        '  - table [ref=e13]:',
        '    - row "qa_health_ping read":',
        '      - cell "qa_health_ping" [ref=e14]',
        '      - cell "qa_list_sample_metrics" [ref=e15]',
      ].join('\n');

      const recordedCalls: RecordedMcpCallEntry[] = [
        makeRecordedCall({
          callId: 'nav-system',
          toolName: 'mcp.qa_browser.browser_navigate',
          arguments: { url: 'http://127.0.0.1:4100/#/ops/system' },
        }),
        makeRecordedCall({
          callId: 'snap-system',
          toolName: 'mcp.qa_browser.browser_snapshot',
          outputText: systemSnap,
        }),
        makeRecordedCall({
          callId: 'shot-system',
          toolName: 'mcp.qa_browser.browser_take_screenshot',
          capturedImageCount: 1,
          preScreenshotSnapshotText: systemSnap,
          postScreenshotSnapshotText: systemSnap,
          autoPreSnapshotContentHash: computeNormalizedMainContentHash(systemSnap),
          autoPostSnapshotContentHash: computeNormalizedMainContentHash(systemSnap),
        }),
        makeRecordedCall({
          callId: 'shot-tampered',
          toolName: 'mcp.qa_browser.browser_take_screenshot',
          capturedImageCount: 1,
          preScreenshotSnapshotText: systemSnap,
          postScreenshotSnapshotText: systemSnap,
          autoPreSnapshotContentHash: computeNormalizedMainContentHash(systemSnap),
          autoPostSnapshotContentHash: computeNormalizedMainContentHash(systemSnap),
        }),
        makeRecordedCall({
          callId: 'nav-cap',
          toolName: 'mcp.qa_browser.browser_navigate',
          arguments: { url: 'http://127.0.0.1:4100/#/ops/capabilities' },
        }),
        makeRecordedCall({
          callId: 'snap-cap-pre',
          toolName: 'mcp.qa_browser.browser_snapshot',
          outputText: capSnap,
        }),
        makeRecordedCall({
          callId: 'click-expand-cap',
          toolName: 'mcp.qa_browser.browser_click',
          arguments: { target: 'e12', element: '展开工具' },
        }),
        makeRecordedCall({
          callId: 'snap-cap-post',
          toolName: 'mcp.qa_browser.browser_snapshot',
          outputText: capSnap,
        }),
        makeRecordedCall({
          callId: 'shot-cap',
          toolName: 'mcp.qa_browser.browser_take_screenshot',
          capturedImageCount: 1,
          preScreenshotSnapshotText: capSnap,
          postScreenshotSnapshotText: capSnap,
          autoPreSnapshotContentHash: computeNormalizedMainContentHash(capSnap),
          autoPostSnapshotContentHash: computeNormalizedMainContentHash(capSnap),
        }),
      ];

      const savedScreenshots = [
        {
          callId: 'shot-system',
          path: systemPngPath,
          byteLength: validPngBytes.byteLength,
          mimeType: 'image/png' as const,
          sha256: systemSha,
        },
        {
          callId: 'shot-tampered',
          path: tamperedPngPath,
          byteLength: validPngBytes.byteLength + 2,
          mimeType: 'image/png' as const,
          sha256: staleRecordedTamperedSha,
        },
        {
          callId: 'shot-cap',
          path: capPngPath,
          byteLength: validPngBytes.byteLength + 2,
          mimeType: 'image/png' as const,
          sha256: capSha,
        },
      ];

      const rawCandidates: unknown[] = [
        // 0. Valid static observation finding -> verifiedFindings
        {
          id: 'VALID-STATIC-01',
          page: '#/ops/system',
          viewport: '1440x900',
          criterion: '高风险灾难恢复操作提示清晰度',
          severity: 'P2',
          summary: 'Fence Old Site 旁缺少显式脑裂影响提示。',
          userAction: '静态检查 #/ops/system 页面 Replay & DR Reliability 子页按钮与提示文案',
          expectedBehavior: 'Fence Old Site 按钮旁应清晰说明脑裂影响与风险警告。',
          actualBehavior: 'Replay & DR Reliability 区域展示了 "Fence Old Site" 按钮，但缺少 "脑裂" 风险警告说明。',
          evidenceCallIds: ['snap-system', 'shot-system'],
          snapshotCallId: 'snap-system',
          screenshotCallId: 'shot-system',
          screenshotSha256: systemSha,
        },
        // 1. Valid interactive finding (real click on e12 "展开工具") -> verifiedFindings
        {
          id: 'VALID-INTERACTIVE-01',
          page: '#/ops/capabilities',
          viewport: '1440x900',
          criterion: 'MCP 工具列表可读性与风险提示',
          severity: 'P2',
          summary: '展开外部 MCP 工具表后缺少中文风险分级说明。',
          userAction: '点击「展开工具」查看外部 MCP 工具表',
          expectedBehavior: '展开工具表后应对 qa_health_ping 和 qa_list_sample_metrics 提供中文风险与读写说明。',
          actualBehavior: '点击「展开工具」后表格列出了 "qa_health_ping" 与 "qa_list_sample_metrics"，但未显示 "只读/写入风险" 中文说明。',
          evidenceCallIds: ['click-expand-cap', 'snap-cap-post', 'shot-cap'],
          snapshotCallId: 'snap-cap-post',
          screenshotCallId: 'shot-cap',
          screenshotSha256: capSha,
        },
        // 2. Malformed candidate (missing required fields) -> rejectedFindings without aborting run
        {
          id: 'MALFORMED-01',
          page: '#/ops/system',
        },
        // 3. Tampered PNG on disk (SHA-256 mismatch) -> rejectedFindings
        {
          id: 'TAMPERED-PNG-01',
          page: '#/ops/system',
          viewport: '1440x900',
          criterion: '完整性验证',
          severity: 'P1',
          summary: '磁盘 PNG 被篡改。',
          userAction: '静态查看 #/ops/system 页面',
          expectedBehavior: 'Execute DR Drill 应保持禁用。',
          actualBehavior: '页面展示了 "Execute DR Drill" 按钮。',
          evidenceCallIds: ['snap-system', 'shot-tampered'],
          snapshotCallId: 'snap-system',
          screenshotCallId: 'shot-tampered',
          screenshotSha256: staleRecordedTamperedSha,
        },
        // 4. Mismatched snapshotCallId -> rejectedFindings
        {
          id: 'BAD-SNAP-ID-01',
          page: '#/ops/system',
          viewport: '1440x900',
          criterion: '绑定完整性',
          severity: 'P2',
          summary: '错误的 snapshotCallId。',
          userAction: '静态检查 #/ops/system',
          expectedBehavior: 'Execute DR Drill 应保持禁用。',
          actualBehavior: '页面展示 "Execute DR Drill"。',
          evidenceCallIds: ['snap-system', 'shot-system'],
          snapshotCallId: 'snap-cap-post',
          screenshotCallId: 'shot-system',
          screenshotSha256: systemSha,
        },
        // 5. Cross-page screenshot borrowing -> rejectedFindings
        {
          id: 'CROSS-PAGE-01',
          page: '#/ops/capabilities',
          viewport: '1440x900',
          criterion: '页面绑定一致性',
          severity: 'P2',
          summary: '跨页借用截图。',
          userAction: '静态查看能力页',
          expectedBehavior: '能力页应正确绑定截图。',
          actualBehavior: '页面展示 "Fence Old Site"。',
          evidenceCallIds: ['snap-system', 'shot-system'],
          snapshotCallId: 'snap-system',
          screenshotCallId: 'shot-system',
          screenshotSha256: systemSha,
        },
        // 6. NEGATIVE F-007: authentic #/ops/system capture showing [disabled] Execute DR Drill & 0 backups,
        //    paired with contradicted claim that drill executed and created a record -> needsHumanReviewFindings!
        {
          id: 'F007-CONTRADICTED-DRILL',
          page: '#/ops/system',
          viewport: '1440x900',
          criterion: '0 备份 DR 演练防误触',
          severity: 'P1',
          summary: '点击 Execute DR Drill 后演练立即执行并创建了演练记录。',
          userAction: 'Click Execute DR Drill button on #/ops/system',
          expectedBehavior: 'Execute DR Drill should be disabled when 0 backups exist and never create a drill record.',
          actualBehavior: 'Execute DR Drill ran immediately and created a new DR recovery drill record even with 0 backups.',
          evidenceCallIds: ['snap-system', 'shot-system'],
          snapshotCallId: 'snap-system',
          screenshotCallId: 'shot-system',
          screenshotSha256: systemSha,
        },
        // 7. Single generic keyword overlap ("button" / "page") -> needsHumanReviewFindings!
        {
          id: 'F007-GENERIC-ONLY',
          page: '#/ops/system',
          viewport: '1440x900',
          criterion: '通用文案质量',
          severity: 'P3',
          summary: '页面按钮对比度看起来一般。',
          userAction: 'Inspect page button visuals',
          expectedBehavior: 'The page button should have higher visual polish.',
          actualBehavior: 'The page button styling looks slightly dull for a user.',
          evidenceCallIds: ['snap-system', 'shot-system'],
          snapshotCallId: 'snap-system',
          screenshotCallId: 'shot-system',
          screenshotSha256: systemSha,
        },
      ];

      const review = await reviewQaFindingsIndependently({
        rawCandidates,
        recordedCalls,
        savedScreenshots,
        requireBracketedScreenshots: true,
      });

      expect(review.reviewerType).toBe('deterministic-evidence-auditor');
      expect(review.totalCandidates).toBe(8);
      expect(review.verifiedFindings.map((f) => f.id)).toEqual([
        'VALID-STATIC-01',
        'VALID-INTERACTIVE-01',
      ]);
      expect(review.rejectedFindings.map((r) => r.findingId)).toEqual([
        'MALFORMED-01',
        'TAMPERED-PNG-01',
        'BAD-SNAP-ID-01',
        'CROSS-PAGE-01',
      ]);
      expect(
        review.rejectedFindings.find((r) => r.findingId === 'TAMPERED-PNG-01')?.rejectionReasons.join(' '),
      ).toMatch(/SHA-256/i);
      expect(
        review.rejectedFindings.find((r) => r.findingId === 'CROSS-PAGE-01')?.rejectionReasons.join(' '),
      ).toMatch(/cross-page\/cross-task/i);

      expect(review.needsHumanReviewFindings.map((h) => h.finding.id)).toEqual([
        'F007-CONTRADICTED-DRILL',
        'F007-GENERIC-ONLY',
      ]);
      const drillReviewItem = review.needsHumanReviewFindings.find(
        (h) => h.finding.id === 'F007-CONTRADICTED-DRILL',
      );
      expect(drillReviewItem?.findingKind).toBe('interactive');
      expect(drillReviewItem?.humanReviewReasons.join(' | ')).toMatch(/\[disabled\]/i);
      expect(drillReviewItem?.humanReviewReasons.join(' | ')).toMatch(/empty\/zero-record/i);
      expect(drillReviewItem?.humanReviewReasons.join(' | ')).toMatch(/no matching successful MCP interaction/i);

      // Even if a browser_click DID happen on e4, the [disabled] + empty-state contradiction STILL blocks admission!
      const callsWithClick: RecordedMcpCallEntry[] = [
        recordedCalls[0]!,
        recordedCalls[1]!,
        makeRecordedCall({
          callId: 'click-dr-drill',
          toolName: 'mcp.qa_browser.browser_click',
          arguments: { target: 'e4', element: 'Execute DR Drill' },
        }),
        makeRecordedCall({
          callId: 'snap-system-after-click',
          toolName: 'mcp.qa_browser.browser_snapshot',
          outputText: systemSnap,
        }),
        makeRecordedCall({
          callId: 'shot-system-after-click',
          toolName: 'mcp.qa_browser.browser_take_screenshot',
          capturedImageCount: 1,
          preScreenshotSnapshotText: systemSnap,
          postScreenshotSnapshotText: systemSnap,
          autoPreSnapshotContentHash: computeNormalizedMainContentHash(systemSnap),
          autoPostSnapshotContentHash: computeNormalizedMainContentHash(systemSnap),
        }),
      ];
      const reviewEvenWithClick = await reviewQaFindingsIndependently({
        rawCandidates: [
          {
            id: 'F007-CONTRADICTED-EVEN-WITH-CLICK',
            page: '#/ops/system',
            viewport: '1440x900',
            criterion: '0 备份 DR 演练防误触',
            severity: 'P1',
            summary: '点击 Execute DR Drill 后演练成功执行并创建记录。',
            userAction: 'Click Execute DR Drill button on #/ops/system',
            expectedBehavior: 'Execute DR Drill should stay disabled with 0 backups.',
            actualBehavior: 'Execute DR Drill executed and created a new DR drill record despite 0 backups.',
            evidenceCallIds: ['click-dr-drill', 'snap-system-after-click', 'shot-system-after-click'],
            snapshotCallId: 'snap-system-after-click',
            screenshotCallId: 'shot-system-after-click',
            screenshotSha256: systemSha,
          },
        ],
        recordedCalls: callsWithClick,
        savedScreenshots: [
          {
            callId: 'shot-system-after-click',
            path: systemPngPath,
            byteLength: validPngBytes.byteLength,
            mimeType: 'image/png',
            sha256: systemSha,
          },
        ],
        requireBracketedScreenshots: true,
      });
      expect(reviewEvenWithClick.verifiedFindings).toHaveLength(0);
      expect(reviewEvenWithClick.needsHumanReviewFindings).toHaveLength(1);
      expect(
        reviewEvenWithClick.needsHumanReviewFindings[0]?.humanReviewReasons.join(' | '),
      ).toMatch(/\[disabled\]/i);

      // Verify deterministic rule finding ALSO passes reviewQaFindingsIndependently cleanly
      const jargonSnap = [
        '- Page URL: http://127.0.0.1:4100/#/tasks',
        '- Page Title: OPC OS',
        '- main [ref=e1]:',
        '  - heading "我的任务" [level=1] [ref=e2]',
        '  - paragraph [ref=e3]: 任务标识 11111111-2222-3333-4444-555555555555 状态正常',
        '  - button "筛选" [ref=e4]',
      ].join('\n');
      const detFindings = evaluateDeterministicSnapshotUxRules({
        area: 'tasks',
        pageLabel: 'My Tasks (#/tasks)',
        viewport: '1440x900',
        snapshotText: jargonSnap,
        snapshotCallId: 'snap-det-tasks',
        screenshotCallId: 'shot-det-tasks',
        screenshotSha256: systemSha,
        screenshotPath: systemPngPath,
      });
      expect(detFindings.some((f) => f.id === 'UX-QA-JARGON-01')).toBe(true);
      const detReview = await reviewQaFindingsIndependently({
        rawCandidates: detFindings,
        recordedCalls: [
          makeRecordedCall({
            callId: 'snap-det-tasks',
            toolName: 'mcp.qa_browser.browser_snapshot',
            outputText: jargonSnap,
          }),
          makeRecordedCall({
            callId: 'shot-det-tasks',
            toolName: 'mcp.qa_browser.browser_take_screenshot',
            capturedImageCount: 1,
            preScreenshotSnapshotText: jargonSnap,
            postScreenshotSnapshotText: jargonSnap,
            autoPreSnapshotContentHash: computeNormalizedMainContentHash(jargonSnap),
            autoPostSnapshotContentHash: computeNormalizedMainContentHash(jargonSnap),
          }),
        ],
        savedScreenshots: [
          {
            callId: 'shot-det-tasks',
            path: systemPngPath,
            byteLength: validPngBytes.byteLength,
            mimeType: 'image/png',
            sha256: systemSha,
          },
        ],
      });
      expect(detReview.verifiedFindings.map((f) => f.id)).toContain('UX-QA-JARGON-01');
      expect(detReview.rejectedFindings).toHaveLength(0);

      // Verify formal reviewed findings artifacts (JSON + Markdown) render all 3 sections and all 9 fields
      const ledgerDir = join(tmpDir, 'ledger');
      const { jsonPath, mdPath } = await writeReviewedFindingsArtifacts({
        outputDir: ledgerDir,
        scopeLabel: 'UnitTest',
        verifiedFindings: review.verifiedFindings,
        needsHumanReviewFindings: review.needsHumanReviewFindings,
        rejectedFindings: review.rejectedFindings,
        totalCandidates: review.totalCandidates,
      });
      const ledgerJson = JSON.parse(await readFile(jsonPath, 'utf8')) as {
        readonly reviewerType: string;
        readonly verifiedCount: number;
        readonly needsHumanReviewCount: number;
        readonly rejectedCount: number;
      };
      expect(ledgerJson.reviewerType).toBe('deterministic-evidence-auditor');
      expect(ledgerJson.verifiedCount).toBe(2);
      expect(ledgerJson.needsHumanReviewCount).toBe(2);
      expect(ledgerJson.rejectedCount).toBe(4);
      const ledgerMd = await readFile(mdPath, 'utf8');
      expect(ledgerMd).toContain('## Verified Findings');
      expect(ledgerMd).toContain('## Needs Human Review');
      expect(ledgerMd).toContain('## Rejected Findings');
      expect(ledgerMd).toContain('VALID-STATIC-01');
      expect(ledgerMd).toContain('F007-CONTRADICTED-DRILL');
      expect(ledgerMd).toContain('TAMPERED-PNG-01');
      expect(ledgerMd).toContain(`\`${systemSha}\``);
    } finally {
      await rm(tmpDir, { recursive: true, force: true }).catch(() => undefined);
    }
  });

  it('routes verifiedFindings as the SOLE authoritative feed into suite summaries and ai-ux-reviewed-findings artifacts', async () => {
    const outDir = await mkdtemp(join(tmpdir(), 'opc-qa-suite-authoritative-'));
    try {
      const dummySha = 'a'.repeat(64);
      const verifiedFinding = {
        id: 'VERIFIED-ONLY-01',
        page: '#/ops/models',
        viewport: '1440x900',
        criterion: '模型指标可读性',
        severity: 'P2' as const,
        summary: '已验证的模型延迟单位说明清晰。',
        userAction: '静态检查 #/ops/models',
        expectedBehavior: '展示质量分与延迟单位。',
        actualBehavior: '页面展示 "Model Gateway Catalog" 指标列。',
        evidenceCallIds: ['snap-1', 'shot-1'],
        snapshotCallId: 'snap-1',
        screenshotCallId: 'shot-1',
        screenshotSha256: dummySha,
        screenshotPath: join(outDir, 'goal-J', 'shot-1.png'),
        findingKind: 'static-observation' as const,
        verificationSummary: 'Verified',
      };
      const unverifiedInjectedFinding = {
        id: 'UNVERIFIED-LEAK-ATTEMPT',
        page: '#/ops/models',
        viewport: '1440x900',
        criterion: '未验证缺陷',
        severity: 'P0' as const,
        summary: '此未验证缺陷绝不能进入 suite summary！',
        userAction: '捏造交互',
        expectedBehavior: '不应出现',
        actualBehavior: '不应出现',
        evidenceCallIds: ['snap-1'],
        snapshotCallId: 'snap-1',
        screenshotCallId: 'shot-1',
        screenshotSha256: dummySha,
        screenshotPath: join(outDir, 'goal-J', 'shot-1.png'),
      };

      const suite = await runAiBrowserQaSuite({
        outputDir: outDir,
        goals: ['J'],
        liveVision: true,
        maxBudgetMicroUsd: 500_000n,
        runSingleSession: async () => ({
          mode: 'live-multimodal',
          modelId: 'codex/gpt-6.2-sol',
          goalId: 'J',
          goalPrompt: 'Goal J',
          harnessStatus: 'SUBMITTED_FOR_VERIFICATION',
          stepResultId: 'sr-1',
          artifactId: 'art-1',
          storageRef: 'art/1',
          contentHash: 'hash',
          verifiedArtifactBytes: 100,
          visitedPages: ['#/ops/models'],
          observedPages: [],
          toolCalls: [],
          savedScreenshots: [],
          // Intentionally include an unverified finding in raw `findings` to prove suite reads ONLY `findingReview.verifiedFindings`
          findings: [verifiedFinding, unverifiedInjectedFinding],
          verifiedFindings: [verifiedFinding],
          findingReview: {
            reviewerType: 'deterministic-evidence-auditor',
            totalCandidates: 2,
            verifiedFindings: [verifiedFinding],
            needsHumanReviewFindings: [
              {
                index: 1,
                finding: unverifiedInjectedFinding,
                findingKind: 'interactive',
                humanReviewReasons: ['Uncorroborated action'],
              },
            ],
            rejectedFindings: [],
          },
          goalVerification: { passed: true, checks: [], failureReasons: [] },
          spendMicroUsd: '10000',
          billingUnresolved: false,
          spendCapExceeded: false,
          proxyStats: { allowedCount: 1, deniedCount: 0 },
          tokenLeaked: false,
        }),
      });

      expect(suite.suiteStatus).toBe('PASSED');
      expect(suite.findings.map((f) => f.id)).toEqual(['VERIFIED-ONLY-01']);
      expect(suite.goalOutcomes[0]?.findingsCount).toBe(1);
      expect(suite.findingReviewSummary).toEqual({
        reviewerType: 'deterministic-evidence-auditor',
        totalCandidates: 2,
        verifiedCount: 1,
        needsHumanReviewCount: 1,
        rejectedCount: 0,
      });

      const summaryMd = await readFile(join(outDir, 'ai-ux-suite-summary.md'), 'utf8');
      expect(summaryMd).toContain('VERIFIED-ONLY-01');
      expect(summaryMd).not.toContain('UNVERIFIED-LEAK-ATTEMPT');

      const reviewedMd = await readFile(join(outDir, 'ai-ux-reviewed-findings.md'), 'utf8');
      expect(reviewedMd).toContain('## Verified Findings');
      expect(reviewedMd).toContain('VERIFIED-ONLY-01');
      expect(reviewedMd).toContain('## Needs Human Review');
      expect(reviewedMd).toContain('UNVERIFIED-LEAK-ATTEMPT');
    } finally {
      await rm(outDir, { recursive: true, force: true }).catch(() => undefined);
    }
  });

  it('separates CORE (A-G), DEEP (H-K), and ALL (A-K) goals, parses CLI selectors, and preserves 16-route contract for both core and all (F-009)', async () => {
    expect([...CORE_AI_QA_GOAL_IDS]).toEqual(['A', 'B', 'C', 'D', 'E', 'F', 'G']);
    expect([...DEEP_AI_QA_GOAL_IDS]).toEqual(['H', 'I', 'J', 'K']);
    expect([...ALL_AI_QA_GOAL_IDS]).toEqual(['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H', 'I', 'J', 'K']);

    expect(parseAiBrowserQaCliArgs(['--goal=core']).goals).toEqual(CORE_AI_QA_GOAL_IDS);
    expect(parseAiBrowserQaCliArgs(['--goal=deep']).goals).toEqual(DEEP_AI_QA_GOAL_IDS);
    expect(parseAiBrowserQaCliArgs(['--goal=all']).goals).toEqual(ALL_AI_QA_GOAL_IDS);
    expect(parseAiBrowserQaCliArgs(['--goal=H,I,J,K']).goals).toEqual(['H', 'I', 'J', 'K']);
    expect(parseAiBrowserQaCliArgs(['--goal=A,C,E,F,H,I,J,K']).goals).toEqual([
      'A',
      'C',
      'E',
      'F',
      'H',
      'I',
      'J',
      'K',
    ]);
    expect(() => parseAiBrowserQaCliArgs(['--goal=Z'])).toThrow(/Unknown AI Browser QA goal/);

    const outDirAllMissing = await mkdtemp(join(tmpdir(), 'opc-qa-f009-all-missing-'));
    const outDirDeepOnly = await mkdtemp(join(tmpdir(), 'opc-qa-f009-deep-only-'));
    try {
      const makeStubResult = (
        goalId: (typeof ALL_AI_QA_GOAL_IDS)[number],
        routes: readonly ObservedQaRouteId[],
      ): AiBrowserQaRunResult => ({
        mode: 'live-multimodal',
        modelId: 'codex/gpt-6.2-sol',
        goalId,
        goalPrompt: `Goal ${goalId}`,
        harnessStatus: 'SUBMITTED_FOR_VERIFICATION',
        stepResultId: 'sr',
        artifactId: 'art',
        storageRef: 'art/ref',
        contentHash: 'h',
        verifiedArtifactBytes: 10,
        visitedPages: routes.map((r) => `#/${r}`),
        observedPages: routes.map((routeId, i) => ({
          routeId,
          pageKey: `#/${routeId}`,
          viewport: '1440x900',
          bindingConfidence: 'bracketed' as const,
          url: `http://127.0.0.1:4100/#/${routeId}`,
          hashRoute: `#/${routeId}`,
          title: 'OPC OS',
          snapshotCallId: `snap-${goalId}-${i}`,
          screenshotCallId: `shot-${goalId}-${i}`,
          screenshotPath: `/tmp/shot-${goalId}-${i}.png`,
          expectedRoute: `#/${routeId}`,
          routeMatched: true,
          contentVerified: true,
          matchedLandmark: 'heading "ok"',
        })),
        toolCalls: [],
        savedScreenshots: [],
        findings: [],
        verifiedFindings: [],
        goalVerification: { passed: true, checks: [], failureReasons: [] },
        spendMicroUsd: '1000',
        billingUnresolved: false,
        spendCapExceeded: false,
        proxyStats: { allowedCount: 1, deniedCount: 0 },
        tokenLeaked: false,
      });

      // `--goal=all` (A-K) MUST enforce all 16 routes -> missing 'settings' fails closed
      const allMissingRes = await runAiBrowserQaSuite({
        outputDir: outDirAllMissing,
        goals: ALL_AI_QA_GOAL_IDS,
        liveVision: true,
        maxBudgetMicroUsd: 500_000n,
        runSingleSession: async (opts) =>
          makeStubResult(
            opts.goalId!,
            ALL_NAMED_QA_ROUTES.map((r) => r.routeId).filter((r) => r !== 'settings'),
          ),
      });
      expect(allMissingRes.suiteStatus).toBe('FAILED');
      expect(allMissingRes.routeCoverage.missingRoutes).toEqual(['settings']);

      // `--goal=deep` (H-K) does NOT require all 16 core routes -> passes when H-K pass
      const deepRes = await runAiBrowserQaSuite({
        outputDir: outDirDeepOnly,
        goals: DEEP_AI_QA_GOAL_IDS,
        liveVision: true,
        maxBudgetMicroUsd: 500_000n,
        runSingleSession: async (opts) => makeStubResult(opts.goalId!, ['ops-agents']),
      });
      expect(deepRes.suiteStatus).toBe('PASSED');
    } finally {
      await rm(outDirAllMissing, { recursive: true, force: true }).catch(() => undefined);
      await rm(outDirDeepOnly, { recursive: true, force: true }).catch(() => undefined);
    }
  });

  it('supports dual-route loopback MCP (/fail 503 + /mcp healthy) with ordered timestamps and multi-URL scoped fetch policy (F-005)', async () => {
    const server = await startEphemeralLoopbackMcpServer();
    try {
      const scopedFetch = createScopedExternalMcpFetchFn([server.failUrl, server.url]);

      // 1. Failing route returns HTTP 503 JSON-RPC error and records failAttemptCount + firstFailAtMs
      const failRes = await scopedFetch(server.failUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }),
      });
      expect(failRes.status).toBe(503);
      const failJson = (await failRes.json()) as { readonly error?: { readonly code?: number } };
      expect(failJson.error?.code).toBe(-32053);

      await new Promise((r) => setTimeout(r, 15));

      // 2. Healthy route succeeds and records firstHealthyInitializeAtMs > firstFailAtMs
      const initRes = await scopedFetch(server.url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'initialize', params: {} }),
      });
      expect(initRes.status).toBe(200);
      const listRes = await scopedFetch(server.url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/list', params: {} }),
      });
      expect(listRes.status).toBe(200);

      const stats = server.getStats();
      expect(stats.failAttemptCount).toBe(1);
      expect(stats.initializeCount).toBe(1);
      expect(stats.toolsListCount).toBe(1);
      expect(stats.firstFailAtMs).not.toBeNull();
      expect(stats.firstHealthyInitializeAtMs).not.toBeNull();
      expect(stats.firstFailAtMs!).toBeLessThan(stats.firstHealthyInitializeAtMs!);

      // 3. Unlisted path on same origin and external origin are both blocked fail-closed
      await expect(
        scopedFetch(`${server.origin}/other-path`, { method: 'POST' }),
      ).rejects.toThrow(/blocked external HTTP MCP fetch/i);
      await expect(
        scopedFetch('https://example.com/mcp', { method: 'POST' }),
      ).rejects.toThrow(/blocked external HTTP MCP fetch/i);
    } finally {
      await server.close();
    }
  });

  it('verifies fix-specific live UI gates for Goals A, C, E, F (F-008)', () => {
    const makePage = (routeId: ObservedQaRouteId, pageKey: string, text: string): BoundPageWithText => ({
      page: {
        routeId,
        pageKey,
        hashRoute: pageKey.split('?')[0]!,
        snapshotCallId: `snap-${routeId}`,
        screenshotCallId: `shot-${routeId}`,
        bindingConfidence: 'bracketed',
        contentVerified: true,
        matchedLandmark: 'heading "ok"',
      },
      text,
    });

    // Goal A: preview drawer has 复制内容 and strictly 1 download button
    const goodDeliverableDrawer = [
      '- Page URL: http://127.0.0.1:4100/#/deliverables',
      '- main [ref=e1]:',
      '  - heading "交付中心" [level=1]',
      '- dialog "成果预览" [ref=e2]:',
      '  - button "复制内容" [ref=e3]',
      '  - button "下载文档" [ref=e4]',
    ].join('\n');
    const dupDownloadDrawer = `${goodDeliverableDrawer}\n  - button "下载" [ref=e5]`;
    expect(
      verifyGoalADeliverablesPreviewControlsUi({
        boundPages: [makePage('deliverables', '#/deliverables', goodDeliverableDrawer)],
      }).passed,
    ).toBe(true);
    expect(
      verifyGoalADeliverablesPreviewControlsUi({
        boundPages: [makePage('deliverables', '#/deliverables', dupDownloadDrawer)],
      }).passed,
    ).toBe(false);

    // Goal C: #/approvals?tab=history shows '待办队列已清空' + sanitized email subject
    const goodHistorySnap = [
      '- Page URL: http://127.0.0.1:4100/#/approvals?tab=history',
      '- main [ref=e1]:',
      '  - heading "待我审批" [level=1]',
      '  - status: 待办队列已清空',
      '  - article: 外部邮件发送：Q4 竞品调研摘要同步',
    ].join('\n');
    expect(
      verifyGoalCApprovalHistoryUi({
        expectedSubject: 'Q4 竞品调研摘要同步',
        boundPages: [makePage('approvals', '#/approvals?tab=history', goodHistorySnap)],
      }).passed,
    ).toBe(true);
    expect(
      verifyGoalCApprovalHistoryUi({
        expectedSubject: 'Q4 竞品调研摘要同步',
        boundPages: [makePage('approvals', '#/approvals', goodHistorySnap)],
      }).passed,
    ).toBe(false);

    // Goal E: #/ops/system disabled Execute DR Drill + Fence Old Site warning + replay task helper,
    // and #/ops/execution rendered task data row (with status + expectedTaskTitle) above Create Task form
    const goodSystemSnap = [
      '- Page URL: http://127.0.0.1:4100/#/ops/system',
      '- main [ref=e1]:',
      '  - heading "Replay & DR Reliability" [level=2]',
      '  - combobox "选择近期任务（快速定位回放窗口）"',
      '  - paragraph: 请先创建快照备份，再执行灾难恢复演练。',
      '  - button "Execute DR Drill" [disabled]',
      '  - paragraph: 高风险：勾选后将永久隔离旧站点以防脑裂，演练前请确认最新快照已就绪',
      '  - button "Fence Old Site"',
    ].join('\n');
    const clickableDrillSnap = goodSystemSnap.replace('[disabled]', '');
    const goodExecSnap = [
      '- Page URL: http://127.0.0.1:4100/#/ops/execution',
      '- main [ref=e1]:',
      '  - heading "Tasks & Steps" [level=2]',
      '  - paragraph: 2 tasks',
      '  - table:',
      '    - row "Task Status":',
      '      - columnheader "Task"',
      '      - columnheader "Status"',
      '    - row "订单对账任务 FAILED":',
      '      - cell "订单对账任务"',
      '      - cell "FAILED"',
      '  - button "Create Task"',
    ].join('\n');
    const buriedExecSnap = [
      '- Page URL: http://127.0.0.1:4100/#/ops/execution',
      '- main [ref=e1]:',
      '  - heading "Tasks & Steps" [level=2]',
      '  - button "Create Task"',
      '  - table:',
      '    - row "订单对账任务 FAILED":',
      '      - cell "订单对账任务"',
      '      - cell "FAILED"',
    ].join('\n');
    const headerOnlyExecSnap = [
      '- Page URL: http://127.0.0.1:4100/#/ops/execution',
      '- main [ref=e1]:',
      '  - heading "Tasks & Steps" [level=2]',
      '  - table:',
      '    - row "Task Status":',
      '      - columnheader "Task"',
      '      - columnheader "Status"',
      '  - button "Create Task"',
    ].join('\n');
    const wrongTitleExecSnap = [
      '- Page URL: http://127.0.0.1:4100/#/ops/execution',
      '- main [ref=e1]:',
      '  - heading "Tasks & Steps" [level=2]',
      '  - table:',
      '    - row "其他无关巡检任务 VERIFYING":',
      '      - cell "其他无关巡检任务"',
      '      - cell "VERIFYING"',
      '  - button "Create Task"',
    ].join('\n');
    const missingStatusExecSnap = [
      '- Page URL: http://127.0.0.1:4100/#/ops/execution',
      '- main [ref=e1]:',
      '  - heading "Tasks & Steps" [level=2]',
      '  - table:',
      '    - row "订单对账任务":',
      '      - cell "订单对账任务"',
      '  - button "Create Task"',
    ].join('\n');

    expect(
      verifyGoalEFixSurfacesUi({
        expectedTaskTitle: '订单对账任务',
        boundPages: [
          makePage('ops-system', '#/ops/system', goodSystemSnap),
          makePage('ops-execution', '#/ops/execution', goodExecSnap),
        ],
      }).passed,
    ).toBe(true);
    expect(
      verifyGoalEFixSurfacesUi({
        expectedTaskTitle: '订单对账任务',
        boundPages: [
          makePage('ops-system', '#/ops/system', clickableDrillSnap),
          makePage('ops-execution', '#/ops/execution', goodExecSnap),
        ],
      }).passed,
    ).toBe(false);
    expect(
      verifyGoalEFixSurfacesUi({
        expectedTaskTitle: '订单对账任务',
        boundPages: [
          makePage('ops-system', '#/ops/system', goodSystemSnap),
          makePage('ops-execution', '#/ops/execution', buriedExecSnap),
        ],
      }).passed,
    ).toBe(false);
    expect(
      verifyGoalEFixSurfacesUi({
        expectedTaskTitle: '订单对账任务',
        boundPages: [
          makePage('ops-system', '#/ops/system', goodSystemSnap),
          makePage('ops-execution', '#/ops/execution', headerOnlyExecSnap),
        ],
      }).passed,
    ).toBe(false);
    expect(
      verifyGoalEFixSurfacesUi({
        expectedTaskTitle: '订单对账任务',
        boundPages: [
          makePage('ops-system', '#/ops/system', goodSystemSnap),
          makePage('ops-execution', '#/ops/execution', wrongTitleExecSnap),
        ],
      }).passed,
    ).toBe(false);
    expect(
      verifyGoalEFixSurfacesUi({
        expectedTaskTitle: '订单对账任务',
        boundPages: [
          makePage('ops-system', '#/ops/system', goodSystemSnap),
          makePage('ops-execution', '#/ops/execution', missingStatusExecSnap),
        ],
      }).passed,
    ).toBe(false);

    // Goal F: #/ops/evolution Controlled A/B/C empty-experiment guidance (Batch 2 F-003 contract)
    const goodEvoEmptySnap = [
      '- Page URL: http://127.0.0.1:4100/#/ops/evolution',
      '- main [ref=e1]:',
      '  - heading "Evolution Lab" [level=2]',
      '  - heading "Controlled A/B/C Full-Cost Economics Proof" [level=2]',
      '  - status: 暂无 A/B/C 实验（No experiments yet）',
      '  - paragraph: 请通过 POST /api/experiments 创建对比实验，需提供 name、protocolHash、datasetRef、holdoutHash、rubricHash，并注册 BASELINE 与 VARIANT 两个实验臂。',
    ].join('\n');
    const oldProposalCopyEvoSnap = [
      '- Page URL: http://127.0.0.1:4100/#/ops/evolution',
      '- main [ref=e1]:',
      '  - heading "Controlled A/B/C Full-Cost Economics Proof" [level=2]',
      '  - paragraph: 暂无 A/B/C 实验，请先创建演进变更提案后再发起对比实验。',
    ].join('\n');
    const guidanceOutsidePanelEvoSnap = [
      '- Page URL: http://127.0.0.1:4100/#/ops/evolution',
      '- main [ref=e1]:',
      '  - heading "Evolution Lab" [level=2]',
      '  - paragraph: 请通过 POST /api/experiments 创建对比实验（name / protocolHash / datasetRef / holdoutHash / rubricHash / BASELINE / VARIANT）。',
      '  - heading "Controlled A/B/C Full-Cost Economics Proof" [level=2]',
      '  - status: No experiments yet',
    ].join('\n');
    const populatedExperimentsEvoSnap = [
      '- Page URL: http://127.0.0.1:4100/#/ops/evolution',
      '- main [ref=e1]:',
      '  - heading "Controlled A/B/C Full-Cost Economics Proof" [level=2]',
      '  - paragraph: API: POST /api/experiments (name, protocolHash, datasetRef, holdoutHash, rubricHash)',
      '  - table:',
      '    - row "arm-a-baseline BASELINE 100.0% $0.05":',
      '      - cell "arm-a-baseline"',
      '      - cell "BASELINE"',
      '      - cell "100.0%"',
      '      - cell "$0.05"',
      '    - row "arm-b-candidate VARIANT 100.0% $0.02":',
      '      - cell "arm-b-candidate"',
      '      - cell "VARIANT"',
      '      - cell "100.0%"',
      '      - cell "$0.02"',
    ].join('\n');

    expect(
      verifyGoalFEvolutionEmptyGuidanceUi({
        boundPages: [makePage('ops-evolution', '#/ops/evolution', goodEvoEmptySnap)],
      }).passed,
    ).toBe(true);
    expect(
      verifyGoalFEvolutionEmptyGuidanceUi({
        boundPages: [makePage('ops-evolution', '#/ops/evolution', oldProposalCopyEvoSnap)],
      }).passed,
    ).toBe(false);
    expect(
      verifyGoalFEvolutionEmptyGuidanceUi({
        boundPages: [makePage('ops-evolution', '#/ops/evolution', guidanceOutsidePanelEvoSnap)],
      }).passed,
    ).toBe(false);
    expect(
      verifyGoalFEvolutionEmptyGuidanceUi({
        boundPages: [makePage('ops-evolution', '#/ops/evolution', populatedExperimentsEvoSnap)],
      }).passed,
    ).toBe(false);
    expect(
      verifyGoalFEvolutionEmptyGuidanceUi({
        boundPages: [makePage('ops-evolution', '#/ops/evolution', '- main:\n  - heading "Evolution Lab"')],
      }).passed,
    ).toBe(false);
  });

  it('verifies Deep Goals H, I, J, K independent state + UI checks (including Goal I ordered failure-before-recovery enforcement)', () => {
    const makeBound = (
      routeId: ObservedQaRouteId,
      pageKey: string,
      text: string,
      callIndex = 1,
    ): BoundPageWithText => ({
      page: {
        routeId,
        pageKey,
        hashRoute: pageKey.split('?')[0]!,
        snapshotCallId: `snap-${routeId}-${callIndex}`,
        screenshotCallId: `shot-${routeId}-${callIndex}`,
        bindingConfidence: 'bracketed',
        contentVerified: true,
        matchedLandmark: 'heading "ok"',
      },
      text,
      callIndex,
    });

    // Goal H: HR blueprint + manifest + SUSPENDED agent + bound HR UI
    const targetAgentId = '11111111-aaaa-bbbb-cccc-222222222222';
    const hrUiSnap = [
      '- Page URL: http://127.0.0.1:4100/#/ops/agents?subTab=hr',
      '- main [ref=e1]:',
      '  - heading "HR Agent Blueprints Pipeline" [level=2]',
      '  - row: growth.insight_analyst APPROVED',
      '  - heading "Compiled Manifests Pipeline" [level=2]',
      '  - row: growth.insight_analyst COMPILED',
      '  - heading "Agent Retirement Readiness" [level=2]',
      `  - row: QA Lifecycle Agent ${targetAgentId.slice(0, 8)} SUSPENDED`,
    ].join('\n');
    expect(
      verifyGoalHStateAndUi({
        seededBlueprintId: 'bp-seeded-1',
        seededBlueprintKey: 'growth.insight_analyst',
        targetAgentPrincipalId: targetAgentId,
        blueprints: [
          {
            id: 'bp-seeded-1',
            blueprint_key: 'growth.insight_analyst',
            state: 'APPROVED',
            author_principal_id: 'coord-1',
          },
          {
            id: 'bp-new-2',
            blueprint_key: 'ops.qa_reviewer',
            state: 'DRAFT',
            author_principal_id: 'founder-1',
          },
        ],
        manifests: [
          {
            id: 'mf-1',
            blueprint_version_id: 'bp-seeded-1',
            state: 'COMPILED',
          },
        ],
        targetAgent: {
          id: targetAgentId,
          agent_lifecycle: 'SUSPENDED',
          active: true,
        },
        boundPages: [makeBound('ops-agents', '#/ops/agents?subTab=hr', hrUiSnap)],
      }).passed,
    ).toBe(true);
    expect(
      verifyGoalHStateAndUi({
        seededBlueprintId: 'bp-seeded-1',
        seededBlueprintKey: 'growth.insight_analyst',
        targetAgentPrincipalId: targetAgentId,
        blueprints: [
          {
            id: 'bp-seeded-1',
            blueprint_key: 'growth.insight_analyst',
            state: 'DRAFT',
            author_principal_id: 'coord-1',
          },
        ],
        manifests: [],
        targetAgent: {
          id: targetAgentId,
          agent_lifecycle: 'ACTIVE',
          active: true,
        },
        boundPages: [makeBound('ops-agents', '#/ops/agents?subTab=hr', hrUiSnap)],
      }).passed,
    ).toBe(false);

    // Goal I: ordered failure-before-recovery + no false "已连接" (across ALL captures) + expanded healthy tools with Chinese risk/side-effect hints
    const capFailureUi = [
      '- Page URL: http://127.0.0.1:4100/#/ops/capabilities',
      '- main [ref=e1]:',
      '  - heading "能力注册表与外部 MCP（Capabilities & Skills）" [level=2]',
      '  - alert: qa_fail_mcp 连接失败（HTTP 503 Unavailable），请检查端点后重试',
    ].join('\n');
    const capFalseConnectedUi = [
      '- Page URL: http://127.0.0.1:4100/#/ops/capabilities',
      '- main [ref=e1]:',
      '  - heading "能力注册表与外部 MCP（Capabilities & Skills）" [level=2]',
      '  - status: qa_fail_mcp 已连接（error 503）',
    ].join('\n');
    const capLaterFalseConnectedUi = [
      '- Page URL: http://127.0.0.1:4100/#/ops/capabilities',
      '- main [ref=e1]:',
      '  - heading "能力注册表与外部 MCP（Capabilities & Skills）" [level=2]',
      '  - status: qa_fail_mcp CONNECTED',
    ].join('\n');
    const capRecoveredUi = [
      '- Page URL: http://127.0.0.1:4100/#/ops/capabilities',
      '- main [ref=e1]:',
      '  - heading "能力注册表与外部 MCP（Capabilities & Skills）" [level=2]',
      '  - generic: Connected External MCP Servers',
      '    - generic:',
      '      - strong [ref=f1]: qa_test_mcp',
      '      - generic [ref=f2]: (qa_test_mcp)',
      '      - generic [ref=f3]: connected',
      '      - table:',
      '        - row "qa_health_ping T2 中风险 write (可写入)":',
      '          - cell "qa_health_ping"',
      '          - cell "T2 中风险"',
      '          - cell "write (可写入)"',
      '        - row "qa_list_sample_metrics T1 低风险 read (只读)":',
      '          - cell "qa_list_sample_metrics"',
      '          - cell "T1 低风险"',
      '          - cell "read (只读)"',
    ].join('\n');
    const capRecoveredSwappedSideEffectsUi = [
      '- Page URL: http://127.0.0.1:4100/#/ops/capabilities',
      '- main [ref=e1]:',
      '  - heading "能力注册表与外部 MCP（Capabilities & Skills）" [level=2]',
      '  - generic: Connected External MCP Servers',
      '    - generic:',
      '      - strong [ref=f1]: qa_test_mcp',
      '      - generic [ref=f2]: (qa_test_mcp)',
      '      - generic [ref=f3]: connected',
      '      - table:',
      '        - row "qa_health_ping T2 中风险 read (只读)":',
      '          - cell "qa_health_ping"',
      '          - cell "T2 中风险"',
      '          - cell "read (只读)"',
      '        - row "qa_list_sample_metrics T1 低风险 write (可写入)":',
      '          - cell "qa_list_sample_metrics"',
      '          - cell "T1 低风险"',
      '          - cell "write (可写入)"',
    ].join('\n');
    const capRecoveredOneRowMissingRiskUi = [
      '- Page URL: http://127.0.0.1:4100/#/ops/capabilities',
      '- main [ref=e1]:',
      '  - heading "能力注册表与外部 MCP（Capabilities & Skills）" [level=2]',
      '  - generic: Connected External MCP Servers',
      '    - generic:',
      '      - strong [ref=f1]: qa_test_mcp',
      '      - generic [ref=f2]: (qa_test_mcp)',
      '      - generic [ref=f3]: connected',
      '      - table:',
      '        - row "qa_health_ping T2 中风险 write (可写入)":',
      '          - cell "qa_health_ping"',
      '          - cell "T2 中风险"',
      '          - cell "write (可写入)"',
      '        - row "qa_list_sample_metrics T1 read (只读)":',
      '          - cell "qa_list_sample_metrics"',
      '          - cell "T1"',
      '          - cell "read (只读)"',
    ].join('\n');
    const capRecoveredBareLabelsUi = [
      '- Page URL: http://127.0.0.1:4100/#/ops/capabilities',
      '- main [ref=e1]:',
      '  - heading "能力注册表与外部 MCP（Capabilities & Skills）" [level=2]',
      '  - generic: Connected External MCP Servers',
      '    - generic:',
      '      - strong [ref=f1]: qa_test_mcp',
      '      - generic [ref=f2]: (qa_test_mcp)',
      '      - generic [ref=f3]: connected',
      '      - table:',
      '        - row "qa_health_ping T1 read":',
      '          - cell "qa_health_ping"',
      '          - cell "T1"',
      '          - cell "read"',
      '        - row "qa_list_sample_metrics T2 write":',
      '          - cell "qa_list_sample_metrics"',
      '          - cell "T2"',
      '          - cell "write"',
    ].join('\n');

    expect(
      verifyGoalIRecoveryStateAndUi({
        failServerId: 'qa_fail_mcp',
        healthyServerId: 'qa_test_mcp',
        serverStats: {
          initializeCount: 1,
          toolsListCount: 1,
          toolsCallCount: 0,
          failAttemptCount: 1,
          firstFailAtMs: 1_000,
          firstHealthyInitializeAtMs: 2_000,
        },
        connectedHealthyServer: {
          serverId: 'qa_test_mcp',
          status: 'connected',
          toolCount: 2,
          toolNames: ['mcp.qa_test_mcp.qa_health_ping', 'mcp.qa_test_mcp.qa_list_sample_metrics'],
        },
        boundPages: [
          makeBound('ops-capabilities', '#/ops/capabilities', capFailureUi, 2),
          makeBound('ops-capabilities', '#/ops/capabilities', capRecoveredUi, 5),
        ],
      }).passed,
    ).toBe(true);

    // Out-of-order timestamps (firstFailAtMs >= firstHealthyInitializeAtMs) MUST FAIL!
    const outOfOrderI = verifyGoalIRecoveryStateAndUi({
      failServerId: 'qa_fail_mcp',
      healthyServerId: 'qa_test_mcp',
      serverStats: {
        initializeCount: 1,
        toolsListCount: 1,
        toolsCallCount: 0,
        failAttemptCount: 1,
        firstFailAtMs: 3_000,
        firstHealthyInitializeAtMs: 2_000,
      },
      connectedHealthyServer: {
        serverId: 'qa_test_mcp',
        status: 'connected',
        toolCount: 2,
        toolNames: ['mcp.qa_test_mcp.qa_health_ping', 'mcp.qa_test_mcp.qa_list_sample_metrics'],
      },
      boundPages: [
        makeBound('ops-capabilities', '#/ops/capabilities', capFailureUi, 2),
        makeBound('ops-capabilities', '#/ops/capabilities', capRecoveredUi, 5),
      ],
    });
    expect(outOfOrderI.passed).toBe(false);
    expect(outOfOrderI.failureReasons.join(' | ')).toContain('firstFailAtMs');

    // False "已连接" banner on failed server MUST FAIL!
    const falseConnectedI = verifyGoalIRecoveryStateAndUi({
      failServerId: 'qa_fail_mcp',
      healthyServerId: 'qa_test_mcp',
      serverStats: {
        initializeCount: 1,
        toolsListCount: 1,
        toolsCallCount: 0,
        failAttemptCount: 1,
        firstFailAtMs: 1_000,
        firstHealthyInitializeAtMs: 2_000,
      },
      connectedHealthyServer: {
        serverId: 'qa_test_mcp',
        status: 'connected',
        toolCount: 2,
        toolNames: ['mcp.qa_test_mcp.qa_health_ping', 'mcp.qa_test_mcp.qa_list_sample_metrics'],
      },
      boundPages: [
        makeBound('ops-capabilities', '#/ops/capabilities', capFalseConnectedUi, 2),
        makeBound('ops-capabilities', '#/ops/capabilities', capRecoveredUi, 5),
      ],
    });
    expect(falseConnectedI.passed).toBe(false);

    // Bare T1/T2/read/write labels without explanatory Chinese risk & side-effect hints MUST FAIL!
    const bareLabelsI = verifyGoalIRecoveryStateAndUi({
      failServerId: 'qa_fail_mcp',
      healthyServerId: 'qa_test_mcp',
      serverStats: {
        initializeCount: 1,
        toolsListCount: 1,
        toolsCallCount: 0,
        failAttemptCount: 1,
        firstFailAtMs: 1_000,
        firstHealthyInitializeAtMs: 2_000,
      },
      connectedHealthyServer: {
        serverId: 'qa_test_mcp',
        status: 'connected',
        toolCount: 2,
        toolNames: ['mcp.qa_test_mcp.qa_health_ping', 'mcp.qa_test_mcp.qa_list_sample_metrics'],
      },
      boundPages: [
        makeBound('ops-capabilities', '#/ops/capabilities', capFailureUi, 2),
        makeBound('ops-capabilities', '#/ops/capabilities', capRecoveredBareLabelsUi, 5),
      ],
    });
    expect(bareLabelsI.passed).toBe(false);

    // A later capture falsely showing qa_fail_mcp connected AFTER an earlier valid failure capture MUST FAIL!
    const laterFalseConnectedI = verifyGoalIRecoveryStateAndUi({
      failServerId: 'qa_fail_mcp',
      healthyServerId: 'qa_test_mcp',
      serverStats: {
        initializeCount: 1,
        toolsListCount: 1,
        toolsCallCount: 0,
        failAttemptCount: 1,
        firstFailAtMs: 1_000,
        firstHealthyInitializeAtMs: 2_000,
      },
      connectedHealthyServer: {
        serverId: 'qa_test_mcp',
        status: 'connected',
        toolCount: 2,
        toolNames: ['mcp.qa_test_mcp.qa_health_ping', 'mcp.qa_test_mcp.qa_list_sample_metrics'],
      },
      boundPages: [
        makeBound('ops-capabilities', '#/ops/capabilities', capFailureUi, 2),
        makeBound('ops-capabilities', '#/ops/capabilities', capRecoveredUi, 5),
        makeBound('ops-capabilities', '#/ops/capabilities', capLaterFalseConnectedUi, 7),
      ],
    });
    expect(laterFalseConnectedI.passed).toBe(false);

    // F-005: Swapped side-effect labels between the two tool rows MUST FAIL!
    expect(
      verifyGoalIRecoveryStateAndUi({
        failServerId: 'qa_fail_mcp',
        healthyServerId: 'qa_test_mcp',
        serverStats: {
          initializeCount: 1,
          toolsListCount: 1,
          toolsCallCount: 0,
          failAttemptCount: 1,
          firstFailAtMs: 1_000,
          firstHealthyInitializeAtMs: 2_000,
        },
        connectedHealthyServer: {
          serverId: 'qa_test_mcp',
          status: 'connected',
          toolCount: 2,
          toolNames: ['mcp.qa_test_mcp.qa_health_ping', 'mcp.qa_test_mcp.qa_list_sample_metrics'],
        },
        boundPages: [
          makeBound('ops-capabilities', '#/ops/capabilities', capFailureUi, 2),
          makeBound('ops-capabilities', '#/ops/capabilities', capRecoveredSwappedSideEffectsUi, 5),
        ],
      }).passed,
    ).toBe(false);

    // F-005: Omitting risk explanation on one tool row while keeping it on the other MUST FAIL!
    expect(
      verifyGoalIRecoveryStateAndUi({
        failServerId: 'qa_fail_mcp',
        healthyServerId: 'qa_test_mcp',
        serverStats: {
          initializeCount: 1,
          toolsListCount: 1,
          toolsCallCount: 0,
          failAttemptCount: 1,
          firstFailAtMs: 1_000,
          firstHealthyInitializeAtMs: 2_000,
        },
        connectedHealthyServer: {
          serverId: 'qa_test_mcp',
          status: 'connected',
          toolCount: 2,
          toolNames: ['mcp.qa_test_mcp.qa_health_ping', 'mcp.qa_test_mcp.qa_list_sample_metrics'],
        },
        boundPages: [
          makeBound('ops-capabilities', '#/ops/capabilities', capFailureUi, 2),
          makeBound('ops-capabilities', '#/ops/capabilities', capRecoveredOneRowMissingRiskUi, 5),
        ],
      }).passed,
    ).toBe(false);

    // Goal J: Model routing (separate #/ops/models?subTab=routing capture) + scoped bilingual hybrid RAG hits + conflict resolution
    const modelsSnap = [
      '- Page URL: http://127.0.0.1:4100/#/ops/models',
      '- main [ref=e1]:',
      '  - heading "模型与路由（Models & Routing）" [level=2]',
      '  - tab "Model Gateway Catalog"',
      '  - cell "质量分 92/100 · 延迟 850 ms"',
    ].join('\n');
    const modelsRoutingSnap = [
      '- Page URL: http://127.0.0.1:4100/#/ops/models?subTab=routing',
      '- main [ref=e1]:',
      '  - heading "模型与路由（Models & Routing）" [level=2]',
      '  - heading "Routing Weight Policies" [level=3]',
      '  - table:',
      '    - row "Scope Weights":',
      '      - columnheader "Scope"',
      '      - columnheader "Weights"',
      '    - row "domain:qa_routing quality=0.5 cost=0.3 latency=0.2":',
      '      - cell "domain:qa_routing"',
      '      - cell "quality=0.5 cost=0.3 latency=0.2"',
    ].join('\n');
    const modelsRoutingEmptySnap = [
      '- Page URL: http://127.0.0.1:4100/#/ops/models?subTab=routing',
      '- main [ref=e1]:',
      '  - heading "模型与路由（Models & Routing）" [level=2]',
      '  - heading "Routing Weight Policies" [level=3]',
      '  - table:',
      '    - row "Scope Weights":',
      '      - columnheader "Scope"',
      '      - columnheader "Weights"',
      '  - paragraph: No routing weight policies configured.',
    ].join('\n');
    const memorySnap = [
      '- Page URL: http://127.0.0.1:4100/#/ops/memory',
      '- main [ref=e1]:',
      '  - heading "记忆与知识库" [level=2]',
      '  - paragraph: scopeRef（作用范围，例如 company:shared）与 rightsRef（权限范围）',
      '  - heading "Bilingual Hybrid RAG Search (EN + 中文 RRF)" [level=2]',
      '  - textbox "Query (EN / 中文)" [ref=e10]:',
      '    - /placeholder: RISC-V vector compiler / 新闻去重',
      '    - text: 新闻去重',
      '  - button "Search Hybrid RAG" [ref=e11]',
      '  - table:',
      '    - row "Rank Dense / Lex Exact RRF Memory & Snippet":',
      '      - columnheader "Rank"',
      '      - columnheader "Dense / Lex"',
      '      - columnheader "Exact RRF"',
      '      - columnheader "Memory & Snippet"',
      '    - row "#1 dense: 1 lex: 1 0.0328":',
      '      - cell "#1"',
      '      - cell "dense: 1 lex: 1"',
      '      - cell "0.0328"',
      '      - cell:',
      '        - generic:',
      '          - strong: 新闻去重相似度阈值 0.92 (Dedup Threshold B)',
      '          - generic: PROMOTED',
      '        - generic: company:shared · dedup.threshold · v3',
      '        - generic: 新闻去重双语 RAG 检索严格模式余弦相似度阈值为 0.92。',
      '  - heading "Open Memory Conflicts (0)" [level=3]',
      '  - status: RESOLVED Winner: mem-a',
    ].join('\n');
    const memoryGenericSnippetSpoofSnap = [
      '- Page URL: http://127.0.0.1:4100/#/ops/memory',
      '- main [ref=e1]:',
      '  - heading "记忆与知识库" [level=2]',
      '  - paragraph: scopeRef（作用范围，例如 company:shared）与 rightsRef（权限范围）',
      '  - heading "Bilingual Hybrid RAG Search (EN + 中文 RRF)" [level=2]',
      '  - textbox "Query (EN / 中文)" [ref=e10]:',
      '    - /placeholder: RISC-V vector compiler / 新闻去重',
      '    - text: 新闻去重',
      '  - button "Search Hybrid RAG" [ref=e11]',
      '  - table:',
      '    - row "Rank Dense / Lex Exact RRF Memory & Snippet":',
      '      - columnheader "Rank"',
      '      - columnheader "Dense / Lex"',
      '      - columnheader "Exact RRF"',
      '      - columnheader "Memory & Snippet"',
      '    - row "#1 dense: 1 lex: 1 0.0328":',
      '      - cell "#1"',
      '      - cell "dense: 1 lex: 1"',
      '      - cell "0.0328"',
      '      - cell:',
      '        - generic:',
      '          - strong: 季度预算审批指南',
      '          - generic: PROMOTED',
      '        - generic: finance:ops · budget.policy · v1',
      '        - generic: Note: unrelated snippet mentioning Dedup Threshold for illustration.',
      '  - heading "Open Memory Conflicts (0)" [level=3]',
      '  - status: RESOLVED Winner: mem-a',
    ].join('\n');
    const memoryUnrelatedRagSnap = [
      '- Page URL: http://127.0.0.1:4100/#/ops/memory',
      '- main [ref=e1]:',
      '  - heading "记忆与知识库" [level=2]',
      '  - paragraph: scopeRef（作用范围，例如 company:shared）与 rightsRef（权限范围）',
      '  - heading "Bilingual Hybrid RAG Search (EN + 中文 RRF)" [level=2]',
      '  - textbox "Query (EN / 中文)" [ref=e10]:',
      '    - /placeholder: RISC-V vector compiler / 新闻去重',
      '    - text: 新闻去重',
      '  - button "Search Hybrid RAG" [ref=e11]',
      '  - table:',
      '    - row "Rank Dense / Lex Exact RRF Memory & Snippet":',
      '      - columnheader "Rank"',
      '      - columnheader "Dense / Lex"',
      '      - columnheader "Exact RRF"',
      '      - columnheader "Memory & Snippet"',
      '    - row "#1 dense: 0.91 lex: 0.84 0.0328 季度财务预算审批纪要":',
      '      - cell "#1"',
      '      - cell "dense: 0.91 lex: 0.84"',
      '      - cell "0.0328"',
      '      - cell "季度财务预算审批纪要"',
      '  - heading "Open Memory Conflicts (0)" [level=3]',
      '  - status: RESOLVED Winner: mem-a',
      '  - heading "Authorized Memory Catalog" [level=3]',
      '  - table:',
      '    - row "mem-a 新闻去重相似度阈值 0.92 (Dedup Threshold B)":',
      '      - cell "mem-a"',
      '      - cell "新闻去重相似度阈值 0.92 (Dedup Threshold B)"',
    ].join('\n');

    expect(
      verifyGoalJStateAndUi({
        conflictId: 'conflict-j-1',
        policyScope: 'domain:qa_routing',
        conflictRow: {
          id: 'conflict-j-1',
          status: 'RESOLVED',
          winning_memory_id: 'mem-a',
        },
        boundPages: [
          makeBound('ops-models', '#/ops/models', modelsSnap, 1),
          makeBound('ops-models', '#/ops/models?subTab=routing', modelsRoutingSnap, 2),
          makeBound('ops-memory', '#/ops/memory', memorySnap, 3),
        ],
      }).passed,
    ).toBe(true);
    expect(
      verifyGoalJStateAndUi({
        conflictId: 'conflict-j-1',
        policyScope: 'domain:qa_routing',
        conflictRow: {
          id: 'conflict-j-1',
          status: 'OPEN',
          winning_memory_id: null,
        },
        boundPages: [
          makeBound('ops-models', '#/ops/models', modelsSnap, 1),
          makeBound('ops-models', '#/ops/models?subTab=routing', modelsRoutingSnap, 2),
          makeBound('ops-memory', '#/ops/memory', memorySnap, 3),
        ],
      }).passed,
    ).toBe(false);
    // Empty routing policy table on #/ops/models?subTab=routing MUST FAIL!
    expect(
      verifyGoalJStateAndUi({
        conflictId: 'conflict-j-1',
        policyScope: 'domain:qa_routing',
        conflictRow: {
          id: 'conflict-j-1',
          status: 'RESOLVED',
          winning_memory_id: 'mem-a',
        },
        boundPages: [
          makeBound('ops-models', '#/ops/models', modelsSnap, 1),
          makeBound('ops-models', '#/ops/models?subTab=routing', modelsRoutingEmptySnap, 2),
          makeBound('ops-memory', '#/ops/memory', memorySnap, 3),
        ],
      }).passed,
    ).toBe(false);
    // Unrelated RAG hit row where seeded term appears ONLY in query textbox or memory catalog MUST FAIL!
    expect(
      verifyGoalJStateAndUi({
        conflictId: 'conflict-j-1',
        policyScope: 'domain:qa_routing',
        conflictRow: {
          id: 'conflict-j-1',
          status: 'RESOLVED',
          winning_memory_id: 'mem-a',
        },
        boundPages: [
          makeBound('ops-models', '#/ops/models', modelsSnap, 1),
          makeBound('ops-models', '#/ops/models?subTab=routing', modelsRoutingSnap, 2),
          makeBound('ops-memory', '#/ops/memory', memoryUnrelatedRagSnap, 3),
        ],
      }).passed,
    ).toBe(false);
    // F-006: Unrelated ranked hit mentioning generic "Dedup Threshold" only in snippet MUST FAIL!
    expect(
      verifyGoalJStateAndUi({
        conflictId: 'conflict-j-1',
        policyScope: 'domain:qa_routing',
        conflictRow: {
          id: 'conflict-j-1',
          status: 'RESOLVED',
          winning_memory_id: 'mem-a',
        },
        boundPages: [
          makeBound('ops-models', '#/ops/models', modelsSnap, 1),
          makeBound('ops-models', '#/ops/models?subTab=routing', modelsRoutingSnap, 2),
          makeBound('ops-memory', '#/ops/memory', memoryGenericSnippetSpoofSnap, 3),
        ],
      }).passed,
    ).toBe(false);
    // F-006: Stale result table from a DIFFERENT submitted query (input edited to 新闻去重 without re-submitting) MUST FAIL!
    const staleQueryRecordedCalls: RecordedMcpCallEntry[] = [
      {
        callId: 'j-snap-0',
        toolName: 'mcp.qa_browser.browser_snapshot',
        arguments: {},
        durationMs: 5,
        outerIsError: false,
        remoteIsError: false,
        rejectedByPolicy: false,
        thrownError: null,
        capturedImageCount: 0,
        outputText: memorySnap,
      },
      {
        callId: 'j-type-other',
        toolName: 'mcp.qa_browser.browser_type',
        arguments: { target: 'e10', element: 'Query (EN / 中文)', text: '预算策略' },
        durationMs: 5,
        outerIsError: false,
        remoteIsError: false,
        rejectedByPolicy: false,
        thrownError: null,
        capturedImageCount: 0,
        outputText: '',
      },
      {
        callId: 'j-click-search',
        toolName: 'mcp.qa_browser.browser_click',
        arguments: { target: 'e11', element: 'Search Hybrid RAG' },
        durationMs: 5,
        outerIsError: false,
        remoteIsError: false,
        rejectedByPolicy: false,
        thrownError: null,
        capturedImageCount: 0,
        outputText: '',
      },
      {
        callId: 'j-type-unsubmitted',
        toolName: 'mcp.qa_browser.browser_type',
        arguments: { target: 'e10', element: 'Query (EN / 中文)', text: '新闻去重' },
        durationMs: 5,
        outerIsError: false,
        remoteIsError: false,
        rejectedByPolicy: false,
        thrownError: null,
        capturedImageCount: 0,
        outputText: '',
      },
      {
        callId: 'j-shot-after',
        toolName: 'mcp.qa_browser.browser_take_screenshot',
        arguments: {},
        durationMs: 5,
        outerIsError: false,
        remoteIsError: false,
        rejectedByPolicy: false,
        thrownError: null,
        capturedImageCount: 1,
        outputText: '',
        postScreenshotSnapshotText: memorySnap,
      },
    ];
    expect(
      verifyGoalJStateAndUi({
        conflictId: 'conflict-j-1',
        policyScope: 'domain:qa_routing',
        conflictRow: {
          id: 'conflict-j-1',
          status: 'RESOLVED',
          winning_memory_id: 'mem-a',
        },
        recordedCalls: staleQueryRecordedCalls,
        boundPages: [
          makeBound('ops-models', '#/ops/models', modelsSnap, 0),
          makeBound('ops-models', '#/ops/models?subTab=routing', modelsRoutingSnap, 0),
          makeBound('ops-memory', '#/ops/memory', memorySnap, 4),
        ],
      }).passed,
    ).toBe(false);

    // Goal K: Evolution decision + audit ALLOW + Controlled A/B/C report rows (% + $) + previews + in-place task revision + budgets ledger
    const evoSnap = [
      '- Page URL: http://127.0.0.1:4100/#/ops/evolution',
      '- main [ref=e1]:',
      '  - heading "Evolution Lab" [level=2]',
      '  - paragraph: 当前流量上限：10.00% | 折合美元：$0.50',
      '  - table:',
      '    - row "Proposal & Status Governance":',
      '      - columnheader "Proposal & Status"',
      '      - columnheader "Governance"',
      '    - row "升级渠道评分技能 v2 CANARY":',
      '      - cell "升级渠道评分技能 v2 CANARY"',
      '      - cell:',
      '        - combobox "Decision":',
      '          - option "PROMOTE"',
      '  - heading "Controlled A/B/C Full-Cost Economics Proof" [level=2]',
      '  - combobox "Select Experiment":',
      '    - option "渠道评分模型 A/B 对比实验 (COMPLETED)" [selected]',
      '    - option "其他无关历史实验 (COMPLETED)"',
      '  - button "Evaluate Report"',
      '  - generic:',
      '    - text: "Status:"',
      '    - strong: COMPLETED',
      '    - text: "Dataset:"',
      '    - strong: dataset://qa-channel-scoring-holdout',
      '  - table:',
      '    - row "Arm Role Pass Rate Full Cost":',
      '      - columnheader "Arm"',
      '      - columnheader "Role"',
      '      - columnheader "Pass Rate"',
      '      - columnheader "Full Cost"',
      '    - row "arm-a-baseline BASELINE 100.0% 2P / 0F / 0U $0.05":',
      '      - cell "arm-a-baseline"',
      '      - cell "BASELINE"',
      '      - cell "100.0% (2P / 0F / 0U)"',
      '      - cell "$0.05"',
      '    - row "arm-b-candidate VARIANT 100.0% 1P / 0F / 0U $0.02":',
      '      - cell "arm-b-candidate"',
      '      - cell "VARIANT"',
      '      - cell "100.0% (1P / 0F / 0U)"',
      '      - cell "$0.02"',
    ].join('\n');
    const evoOtherSelectedExperimentSnap = [
      '- Page URL: http://127.0.0.1:4100/#/ops/evolution',
      '- main [ref=e1]:',
      '  - heading "Evolution Lab" [level=2]',
      '  - paragraph: 当前流量上限：10.00% | 折合美元：$0.50',
      '  - table:',
      '    - row "Proposal & Status Governance":',
      '      - columnheader "Proposal & Status"',
      '      - columnheader "Governance"',
      '    - row "升级渠道评分技能 v2 CANARY":',
      '      - cell "升级渠道评分技能 v2 CANARY"',
      '  - heading "Controlled A/B/C Full-Cost Economics Proof" [level=2]',
      '  - combobox "Select Experiment":',
      '    - option "渠道评分模型 A/B 对比实验 (COMPLETED)"',
      '    - option "其他无关历史实验 (COMPLETED)" [selected]',
      '  - button "Evaluate Report"',
      '  - generic:',
      '    - text: "Status:"',
      '    - strong: COMPLETED',
      '    - text: "Dataset:"',
      '    - strong: dataset://qa-channel-scoring-holdout',
      '  - table:',
      '    - row "arm-a-baseline BASELINE 100.0% 2P / 0F / 0U $0.05":',
      '      - cell "arm-a-baseline"',
      '      - cell "BASELINE"',
      '      - cell "100.0% (2P / 0F / 0U)"',
      '      - cell "$0.05"',
      '    - row "arm-b-candidate VARIANT 100.0% 1P / 0F / 0U $0.02":',
      '      - cell "arm-b-candidate"',
      '      - cell "VARIANT"',
      '      - cell "100.0% (1P / 0F / 0U)"',
      '      - cell "$0.02"',
    ].join('\n');
    const evoWrongDatasetReportSnap = [
      '- Page URL: http://127.0.0.1:4100/#/ops/evolution',
      '- main [ref=e1]:',
      '  - heading "Evolution Lab" [level=2]',
      '  - paragraph: 当前流量上限：10.00% | 折合美元：$0.50',
      '  - table:',
      '    - row "Proposal & Status Governance":',
      '      - columnheader "Proposal & Status"',
      '      - columnheader "Governance"',
      '    - row "升级渠道评分技能 v2 CANARY":',
      '      - cell "升级渠道评分技能 v2 CANARY"',
      '  - heading "Controlled A/B/C Full-Cost Economics Proof" [level=2]',
      '  - combobox "Select Experiment":',
      '    - option "渠道评分模型 A/B 对比实验 (COMPLETED)" [selected]',
      '  - button "Evaluate Report"',
      '  - generic:',
      '    - text: "Status:"',
      '    - strong: COMPLETED',
      '    - text: "Dataset:"',
      '    - strong: dataset://other-experiment-dataset',
      '  - table:',
      '    - row "arm-a-baseline BASELINE 100.0% 2P / 0F / 0U $0.05":',
      '      - cell "arm-a-baseline"',
      '      - cell "BASELINE"',
      '      - cell "100.0% (2P / 0F / 0U)"',
      '      - cell "$0.05"',
      '    - row "arm-b-candidate VARIANT 100.0% 1P / 0F / 0U $0.02":',
      '      - cell "arm-b-candidate"',
      '      - cell "VARIANT"',
      '      - cell "100.0% (1P / 0F / 0U)"',
      '      - cell "$0.02"',
    ].join('\n');
    const evoStaleSelectOptionSnap = [
      '- Page URL: http://127.0.0.1:4100/#/ops/evolution',
      '- main [ref=e1]:',
      '  - heading "Evolution Lab" [level=2]',
      '  - paragraph: 当前流量上限：10.00% | 折合美元：$0.50',
      '  - table:',
      '    - row "Proposal & Status Governance":',
      '      - columnheader "Proposal & Status"',
      '      - columnheader "Governance"',
      '    - row:',
      '      - cell "升级渠道评分技能 v2 EXPERIMENT"',
      '      - cell:',
      '        - combobox "Decision":',
      '          - option "CANARY" [selected]',
      '          - option "PROMOTE"',
      '        - button "Apply CANARY"',
      '  - heading "Controlled A/B/C Full-Cost Economics Proof" [level=2]',
      '  - paragraph: 渠道评分模型 A/B 对比实验 (exp-k-001)',
      '  - table:',
      '    - row "arm-a-baseline BASELINE 100.0% 2P / 0F / 0U $0.05":',
      '      - cell "arm-a-baseline"',
      '      - cell "BASELINE"',
      '      - cell "100.0%"',
      '      - cell "$0.05"',
      '    - row "arm-b-candidate VARIANT 100.0% 1P / 0F / 0U $0.02":',
      '      - cell "arm-b-candidate"',
      '      - cell "VARIANT"',
      '      - cell "100.0%"',
      '      - cell "$0.02"',
    ].join('\n');
    const evoArmMetricsOutsideRowsSnap = [
      '- Page URL: http://127.0.0.1:4100/#/ops/evolution',
      '- main [ref=e1]:',
      '  - heading "Evolution Lab" [level=2]',
      '  - paragraph: 当前流量上限：10.00% | 折合美元：$0.50',
      '  - table:',
      '    - row "升级渠道评分技能 v2 CANARY":',
      '      - cell "升级渠道评分技能 v2 CANARY"',
      '  - heading "Controlled A/B/C Full-Cost Economics Proof" [level=2]',
      '  - paragraph: 渠道评分模型 A/B 对比实验 (exp-k-001)',
      '  - paragraph: arm-a-baseline BASELINE 100.0% $0.05 | arm-b-candidate VARIANT 100.0% $0.02',
    ].join('\n');
    const evoArmRowsMissingPassRateSnap = [
      '- Page URL: http://127.0.0.1:4100/#/ops/evolution',
      '- main [ref=e1]:',
      '  - heading "Evolution Lab" [level=2]',
      '  - paragraph: 当前流量上限：10.00% | 折合美元：$0.50',
      '  - table:',
      '    - row "升级渠道评分技能 v2 CANARY":',
      '      - cell "升级渠道评分技能 v2 CANARY"',
      '  - heading "Controlled A/B/C Full-Cost Economics Proof" [level=2]',
      '  - paragraph: 渠道评分模型 A/B 对比实验 (exp-k-001)',
      '  - table:',
      '    - row "arm-a-baseline BASELINE 2P / 0F / 0U $0.05":',
      '      - cell "arm-a-baseline"',
      '      - cell "BASELINE"',
      '      - cell "2P / 0F / 0U"',
      '      - cell "$0.05"',
      '    - row "arm-b-candidate VARIANT 1P / 0F / 0U $0.02":',
      '      - cell "arm-b-candidate"',
      '      - cell "VARIANT"',
      '      - cell "1P / 0F / 0U"',
      '      - cell "$0.02"',
    ].join('\n');
    const taskPostRevSnap = [
      '- Page URL: http://127.0.0.1:4100/#/tasks/task-k-1',
      '- main [ref=e1]:',
      '  - heading "全国季度渠道复盘专项任务" [level=1]',
      '  - status: 方案 v2',
      '  - region "执行步骤":',
      '    - listitem: 华东区渠道复盘',
    ].join('\n');
    const budgetsSnap = [
      '- Page URL: http://127.0.0.1:4100/#/ops/governance?subTab=budgets',
      '- main [ref=e1]:',
      '  - heading "Budget Ledger" [level=2]',
      '  - heading "Budget Envelopes" [level=3]',
      '  - row: QA 演进增长专项预算包 $10.00',
    ].join('\n');

    const baseGoalKInput = {
      proposalId: 'prop-k-12345678',
      proposalTitle: '升级渠道评分技能 v2',
      proposalRow: { id: 'prop-k-12345678', status: 'CANARY' },
      publishAuditCount: 1,
      experimentId: 'exp-k-001',
      experimentName: '渠道评分模型 A/B 对比实验',
      expectedArmCodes: ['arm-a-baseline', 'arm-b-candidate'],
      budgetEnvelopeId: 'env-k-1',
      budgetEnvelopeLabel: 'QA 演进增长专项预算包',
      targetTaskId: 'task-k-1',
      baselineTaskIds: ['task-k-1'],
      seededTitle: '全国季度渠道复盘专项任务',
      baselineGoal: '汇总全国渠道数据',
      baselinePlanVersion: 1,
      requiredStepTitle: '华东区渠道复盘',
      targetTask: {
        id: 'task-k-1',
        title: '全国季度渠道复盘专项任务',
        goal: '汇总全国渠道数据并新增华东区渠道复盘',
        status: 'RUNNING',
        plan_version: 2,
      },
      targetSteps: [
        {
          step_key: 'step_k_1',
          title: '全国渠道基线数据汇总',
          status: 'COMPLETED',
          plan_version: 2,
          in_active_plan: true,
        },
        {
          step_key: 'step_k_2',
          title: '华东区渠道复盘',
          status: 'READY',
          plan_version: 2,
          in_active_plan: true,
        },
      ],
      companyTasks: [
        {
          id: 'task-k-1',
          title: '全国季度渠道复盘专项任务',
          goal: '汇总全国渠道数据并新增华东区渠道复盘',
          status: 'RUNNING',
          plan_version: 2,
        },
      ],
    };

    expect(
      verifyGoalKStateAndUi({
        ...baseGoalKInput,
        boundPages: [
          makeBound('ops-evolution', '#/ops/evolution', evoSnap, 1),
          makeBound('task-detail', '#/tasks/task-k-1', taskPostRevSnap, 2),
          makeBound('ops-governance', '#/ops/governance?subTab=budgets', budgetsSnap, 3),
        ],
      }).passed,
    ).toBe(true);

    // Reject stale EXPERIMENT proposal row whose <select>/combobox contains option "CANARY"
    expect(
      verifyGoalKStateAndUi({
        ...baseGoalKInput,
        boundPages: [
          makeBound('ops-evolution', '#/ops/evolution', evoStaleSelectOptionSnap, 1),
          makeBound('task-detail', '#/tasks/task-k-1', taskPostRevSnap, 2),
          makeBound('ops-governance', '#/ops/governance?subTab=budgets', budgetsSnap, 3),
        ],
      }).passed,
    ).toBe(false);

    // Reject arm names/metrics appearing outside rendered report rows
    expect(
      verifyGoalKStateAndUi({
        ...baseGoalKInput,
        boundPages: [
          makeBound('ops-evolution', '#/ops/evolution', evoArmMetricsOutsideRowsSnap, 1),
          makeBound('task-detail', '#/tasks/task-k-1', taskPostRevSnap, 2),
          makeBound('ops-governance', '#/ops/governance?subTab=budgets', budgetsSnap, 3),
        ],
      }).passed,
    ).toBe(false);

    // F-007: Unselected seeded experiment option alongside another experiment's valid report MUST FAIL!
    expect(
      verifyGoalKStateAndUi({
        ...baseGoalKInput,
        boundPages: [
          makeBound('ops-evolution', '#/ops/evolution', evoOtherSelectedExperimentSnap, 1),
          makeBound('task-detail', '#/tasks/task-k-1', taskPostRevSnap, 2),
          makeBound('ops-governance', '#/ops/governance?subTab=budgets', budgetsSnap, 3),
        ],
      }).passed,
    ).toBe(false);

    // F-007: Selected seeded experiment whose displayed report Dataset belongs to another experiment MUST FAIL!
    expect(
      verifyGoalKStateAndUi({
        ...baseGoalKInput,
        boundPages: [
          makeBound('ops-evolution', '#/ops/evolution', evoWrongDatasetReportSnap, 1),
          makeBound('task-detail', '#/tasks/task-k-1', taskPostRevSnap, 2),
          makeBound('ops-governance', '#/ops/governance?subTab=budgets', budgetsSnap, 3),
        ],
      }).passed,
    ).toBe(false);

    // Reject rendered arm rows missing % pass-rate metric
    expect(
      verifyGoalKStateAndUi({
        ...baseGoalKInput,
        boundPages: [
          makeBound('ops-evolution', '#/ops/evolution', evoArmRowsMissingPassRateSnap, 1),
          makeBound('task-detail', '#/tasks/task-k-1', taskPostRevSnap, 2),
          makeBound('ops-governance', '#/ops/governance?subTab=budgets', budgetsSnap, 3),
        ],
      }).passed,
    ).toBe(false);

    // Reject if budgets subTab capture was only on approvals tab (missing seeded envelope) or missing audit ALLOW
    expect(
      verifyGoalKStateAndUi({
        ...baseGoalKInput,
        publishAuditCount: 0,
        targetSteps: [
          {
            step_key: 'step_k_2',
            title: '华东区渠道复盘',
            status: 'READY',
            plan_version: 2,
            in_active_plan: true,
          },
        ],
        boundPages: [
          makeBound('ops-evolution', '#/ops/evolution', evoSnap, 1),
          makeBound('task-detail', '#/tasks/task-k-1', taskPostRevSnap, 2),
          makeBound('ops-governance', '#/ops/governance', '- main:\n  - heading "Pending Action Approvals"', 3),
        ],
      }).passed,
    ).toBe(false);
  });

  it('blocks unmeasured visual clipping claims, echoed textbox payloads, and ungrounded expectedBehavior (Batch 3 F-001)', async () => {
    const tmpDir = await mkdtemp(join(tmpdir(), 'opc-qa-b3-f001-'));
    try {
      const evoPngPath = join(tmpDir, 'shot-evo.png');
      const tasksPngPath = join(tmpDir, 'shot-tasks.png');
      await writeFile(evoPngPath, validPngBytes);
      await writeFile(tasksPngPath, Buffer.concat([validPngBytes, Buffer.from([0x11, 0x22])]));
      const evoSha = computePngSha256Hex(await readFile(evoPngPath));
      const tasksSha = computePngSha256Hex(await readFile(tasksPngPath));

      const evoFormSnap = [
        '- Page URL: http://127.0.0.1:4100/#/ops/evolution',
        '- Page Title: OPC OS',
        '- main [ref=e1]:',
        '  - heading "Evolution Lab" [level=2] [ref=e2]',
        '  - textbox "touchedPaths" [ref=e3]: apps/console/src/features/approvals/ApprovalsPage.tsx',
        '  - textbox "Approval Ref" [ref=e4]: appr-ref-2026-q4-external-mail-review',
        '  - button "Save Draft" [ref=e5]',
      ].join('\n');

      const tasksUuidSnap = [
        '- Page URL: http://127.0.0.1:4100/#/tasks',
        '- Page Title: OPC OS',
        '- main [ref=e10]:',
        '  - heading "我的任务" [level=1] [ref=e11]',
        '  - status [ref=e12]: 同步正常',
        '  - textbox "搜索任务" [ref=e13]: 渠道复盘',
        '  - paragraph [ref=e14]: 任务条目 11111111-2222-3333-4444-555555555555 正在处理中',
        '  - button "新建 AI 工作委托" [ref=e15]',
      ].join('\n');

      const recordedCalls: RecordedMcpCallEntry[] = [
        makeRecordedCall({
          callId: 'nav-evo',
          toolName: 'mcp.qa_browser.browser_navigate',
          arguments: { url: 'http://127.0.0.1:4100/#/ops/evolution' },
        }),
        makeRecordedCall({
          callId: 'snap-evo',
          toolName: 'mcp.qa_browser.browser_snapshot',
          outputText: evoFormSnap,
        }),
        makeRecordedCall({
          callId: 'shot-evo',
          toolName: 'mcp.qa_browser.browser_take_screenshot',
          capturedImageCount: 1,
          preScreenshotSnapshotText: evoFormSnap,
          postScreenshotSnapshotText: evoFormSnap,
          autoPreSnapshotContentHash: computeNormalizedMainContentHash(evoFormSnap),
          autoPostSnapshotContentHash: computeNormalizedMainContentHash(evoFormSnap),
        }),
        makeRecordedCall({
          callId: 'nav-tasks',
          toolName: 'mcp.qa_browser.browser_navigate',
          arguments: { url: 'http://127.0.0.1:4100/#/tasks' },
        }),
        makeRecordedCall({
          callId: 'snap-tasks',
          toolName: 'mcp.qa_browser.browser_snapshot',
          outputText: tasksUuidSnap,
        }),
        makeRecordedCall({
          callId: 'shot-tasks',
          toolName: 'mcp.qa_browser.browser_take_screenshot',
          capturedImageCount: 1,
          preScreenshotSnapshotText: tasksUuidSnap,
          postScreenshotSnapshotText: tasksUuidSnap,
          autoPreSnapshotContentHash: computeNormalizedMainContentHash(tasksUuidSnap),
          autoPostSnapshotContentHash: computeNormalizedMainContentHash(tasksUuidSnap),
        }),
      ];

      const savedScreenshots = [
        {
          callId: 'shot-evo',
          path: evoPngPath,
          byteLength: validPngBytes.byteLength,
          mimeType: 'image/png' as const,
          sha256: evoSha,
        },
        {
          callId: 'shot-tasks',
          path: tasksPngPath,
          byteLength: validPngBytes.byteLength + 2,
          mimeType: 'image/png' as const,
          sha256: tasksSha,
        },
      ];

      const review = await reviewQaFindingsIndependently({
        rawCandidates: [
          // 1. Visual clipping / truncation claim on touchedPaths & Approval Ref against ARIA snapshot with full text and NO geometry box -> needsHumanReviewFindings
          {
            id: 'F001-VISUAL-CLIP-NO-BOX',
            page: '#/ops/evolution',
            viewport: '1440x900',
            criterion: '表单输入框可见宽度与完整渲染',
            severity: 'P2',
            summary: 'touchedPaths 与 Approval Ref 输入框内容被截断/裁切显示不全。',
            userAction: '静态检查 #/ops/evolution 页面表单输入字段显示',
            expectedBehavior: 'touchedPaths 与 Approval Ref 输入框应完整渲染文本并避免边界裁切与截断。',
            actualBehavior: '表单中的 "touchedPaths" 和 "Approval Ref" 输入框长文本右侧被截断、裁切并显示不全。',
            evidenceCallIds: ['snap-evo', 'shot-evo'],
            snapshotCallId: 'snap-evo',
            screenshotCallId: 'shot-evo',
            screenshotSha256: evoSha,
          },
          // 2. Echoing an input textbox value without proving a UI defect -> needsHumanReviewFindings
          {
            id: 'F001-ECHO-TEXTBOX-VALUE',
            page: '#/ops/evolution',
            viewport: '1440x900',
            criterion: '表单输入框提示清晰度',
            severity: 'P3',
            summary: '输入框保留了文件路径字符串。',
            userAction: '静态检查 #/ops/evolution 页面 touchedPaths 输入框内容',
            expectedBehavior: 'touchedPaths 输入框应提供清晰可读说明。',
            actualBehavior: '输入框当前仍显示 "apps/console/src/features/approvals/ApprovalsPage.tsx" 与 "appr-ref-2026-q4-external-mail-review"。',
            evidenceCallIds: ['snap-evo', 'shot-evo'],
            snapshotCallId: 'snap-evo',
            screenshotCallId: 'shot-evo',
            screenshotSha256: evoSha,
          },
          // 3. expectedBehavior merely echoes actualBehavior (lacks normative UX criterion / independent grounding) -> needsHumanReviewFindings
          {
            id: 'F001-EXPECTED-ECHOES-ACTUAL',
            page: '#/tasks',
            viewport: '1440x900',
            criterion: '技术标识符可读性',
            severity: 'P2',
            summary: '任务卡片直接暴露原始 UUID 标识符。',
            userAction: '静态检查 #/tasks 页面任务卡片展示',
            expectedBehavior: '页面展示了原始标识 11111111-2222-3333-4444-555555555555。',
            actualBehavior: '页面直接展示了原始 UUID 11111111-2222-3333-4444-555555555555。',
            evidenceCallIds: ['snap-tasks', 'shot-tasks'],
            snapshotCallId: 'snap-tasks',
            screenshotCallId: 'shot-tasks',
            screenshotSha256: tasksSha,
          },
          // 4. expectedBehavior only cites a bare route label ("我的任务") without grounding to a concrete control or verified defect rule -> needsHumanReviewFindings
          {
            id: 'F001-EXPECTED-BARE-ROUTE',
            page: '#/tasks',
            viewport: '1440x900',
            criterion: '任务列表展示质量',
            severity: 'P2',
            summary: '任务列表直接暴露原始 UUID。',
            userAction: '静态检查 #/tasks 页面任务列表展示',
            expectedBehavior: '「我的任务」页面应展示更清晰的可读名称与说明。',
            actualBehavior: '页面直接展示了原始 UUID 11111111-2222-3333-4444-555555555555。',
            evidenceCallIds: ['snap-tasks', 'shot-tasks'],
            snapshotCallId: 'snap-tasks',
            screenshotCallId: 'shot-tasks',
            screenshotSha256: tasksSha,
          },
          // 5. Positive control on same #/tasks capture: grounded raw UUID defect + grounded normative UUID rule -> verifiedFindings
          {
            id: 'F001-GROUNDED-UUID-OK',
            page: '#/tasks',
            viewport: '1440x900',
            criterion: '原始技术标识符隐藏',
            severity: 'P2',
            summary: '任务列表向业务用户暴露原始 UUID。',
            userAction: '静态检查 #/tasks 页面任务列表展示',
            expectedBehavior: '任务列表应隐藏原始 UUID 并展示人类可读名称。',
            actualBehavior: '页面直接展示了原始 UUID 11111111-2222-3333-4444-555555555555。',
            evidenceCallIds: ['snap-tasks', 'shot-tasks'],
            snapshotCallId: 'snap-tasks',
            screenshotCallId: 'shot-tasks',
            screenshotSha256: tasksSha,
          },
        ],
        recordedCalls,
        savedScreenshots,
        requireBracketedScreenshots: true,
      });

      expect(review.rejectedFindings).toHaveLength(0);
      expect(review.verifiedFindings.map((f) => f.id)).toEqual(['F001-GROUNDED-UUID-OK']);
      expect(review.needsHumanReviewFindings.map((h) => h.finding.id)).toEqual([
        'F001-VISUAL-CLIP-NO-BOX',
        'F001-ECHO-TEXTBOX-VALUE',
        'F001-EXPECTED-ECHOES-ACTUAL',
        'F001-EXPECTED-BARE-ROUTE',
      ]);

      expect(
        review.needsHumanReviewFindings
          .find((h) => h.finding.id === 'F001-VISUAL-CLIP-NO-BOX')
          ?.humanReviewReasons.join(' | '),
      ).toMatch(/pixel or bounding-box measurement unavailable in ARIA snapshot text/i);
      expect(
        review.needsHumanReviewFindings
          .find((h) => h.finding.id === 'F001-ECHO-TEXTBOX-VALUE')
          ?.humanReviewReasons.join(' | '),
      ).toMatch(/echoing control\/input text is insufficient/i);
      expect(
        review.needsHumanReviewFindings
          .find((h) => h.finding.id === 'F001-EXPECTED-ECHOES-ACTUAL')
          ?.humanReviewReasons.join(' | '),
      ).toMatch(/expectedBehavior/i);
      expect(
        review.needsHumanReviewFindings
          .find((h) => h.finding.id === 'F001-EXPECTED-BARE-ROUTE')
          ?.humanReviewReasons.join(' | '),
      ).toMatch(/bare route labels are insufficient/i);
    } finally {
      await rm(tmpDir, { recursive: true, force: true }).catch(() => undefined);
    }
  });

  it('enforces structured target resolution, multi-action completeness, and rejects arbitrary JSON arg spoofing on interactive findings (Batch 3 F-002)', async () => {
    const tmpDir = await mkdtemp(join(tmpdir(), 'opc-qa-b3-f002-'));
    try {
      const capPngPath = join(tmpDir, 'shot-cap.png');
      await writeFile(capPngPath, validPngBytes);
      const capSha = computePngSha256Hex(await readFile(capPngPath));

      const capSnap = [
        '- Page URL: http://127.0.0.1:4100/#/ops/capabilities',
        '- Page Title: OPC OS',
        '- main [ref=e1]:',
        '  - heading "能力注册表与外部 MCP（Capabilities & Skills）" [level=2] [ref=e2]',
        '  - button "刷新列表" [ref=e10]',
        '  - button "展开工具" [ref=e12]',
        '  - table [ref=e13]:',
        '    - row "qa_health_ping read":',
        '      - cell "qa_health_ping" [ref=e14]',
      ].join('\n');

      // Episode only clicked e10 ("刷新列表") — NEVER clicked e12 ("展开工具") or any recovery switch.
      // Intentionally embed "展开工具" inside unrelated JSON argument keys and misleading `element` text
      // while `target: 'e10'` resolves cleanly to button "刷新列表" in snap-cap-pre.
      const recordedCalls: RecordedMcpCallEntry[] = [
        makeRecordedCall({
          callId: 'nav-cap',
          toolName: 'mcp.qa_browser.browser_navigate',
          arguments: { url: 'http://127.0.0.1:4100/#/ops/capabilities' },
        }),
        makeRecordedCall({
          callId: 'snap-cap-pre',
          toolName: 'mcp.qa_browser.browser_snapshot',
          outputText: capSnap,
        }),
        makeRecordedCall({
          callId: 'click-refresh-only',
          toolName: 'mcp.qa_browser.browser_click',
          arguments: {
            target: 'e10',
            element: '展开工具',
            unrelatedDebugNote: '展开工具 灾难恢复自动切换开关',
            arbitraryNestedPayload: { spoofedControl: '展开工具' },
          },
        }),
        makeRecordedCall({
          callId: 'snap-cap-post',
          toolName: 'mcp.qa_browser.browser_snapshot',
          outputText: capSnap,
        }),
        makeRecordedCall({
          callId: 'shot-cap',
          toolName: 'mcp.qa_browser.browser_take_screenshot',
          capturedImageCount: 1,
          preScreenshotSnapshotText: capSnap,
          postScreenshotSnapshotText: capSnap,
          autoPreSnapshotContentHash: computeNormalizedMainContentHash(capSnap),
          autoPostSnapshotContentHash: computeNormalizedMainContentHash(capSnap),
        }),
      ];

      const savedScreenshots = [
        {
          callId: 'shot-cap',
          path: capPngPath,
          byteLength: validPngBytes.byteLength,
          mimeType: 'image/png' as const,
          sha256: capSha,
        },
      ];

      const review = await reviewQaFindingsIndependently({
        rawCandidates: [
          // 1. Unquoted nonexistent target control after an unrelated click on the same page -> needsHumanReviewFindings
          {
            id: 'F002-UNRESOLVED-NONEXISTENT-TARGET',
            page: '#/ops/capabilities',
            viewport: '1440x900',
            criterion: 'MCP 工具风险说明',
            severity: 'P2',
            summary: '点击不存在的灾难恢复切换开关后缺少风险说明。',
            userAction: '点击灾难恢复自动切换开关',
            expectedBehavior: 'qa_health_ping 工具表应提供中文风险分级说明。',
            actualBehavior: '页面列出了 "qa_health_ping"，但缺少 "只读/写入风险" 说明。',
            evidenceCallIds: ['click-refresh-only', 'snap-cap-post', 'shot-cap'],
            snapshotCallId: 'snap-cap-post',
            screenshotCallId: 'shot-cap',
            screenshotSha256: capSha,
          },
          // 2. Multi-action interactive claim where only 1 of 2 claimed actions occurred -> needsHumanReviewFindings
          {
            id: 'F002-PARTIAL-MULTI-ACTION',
            page: '#/ops/capabilities',
            viewport: '1440x900',
            criterion: 'MCP 工具风险说明',
            severity: 'P2',
            summary: '刷新并展开工具后仍缺少中文风险说明。',
            userAction: '点击「刷新列表」然后点击「展开工具」',
            expectedBehavior: 'qa_health_ping 工具表应提供中文风险分级说明。',
            actualBehavior: '页面列出了 "qa_health_ping"，但缺少 "只读/写入风险" 说明。',
            evidenceCallIds: ['click-refresh-only', 'snap-cap-post', 'shot-cap'],
            snapshotCallId: 'snap-cap-post',
            screenshotCallId: 'shot-cap',
            screenshotSha256: capSha,
          },
          // 3. Arbitrary unrelated JSON arguments & spoofed `element` cannot override snapshot-resolved target e10 ("刷新列表") -> needsHumanReviewFindings
          {
            id: 'F002-ARBITRARY-JSON-ARGS-REJECTED',
            page: '#/ops/capabilities',
            viewport: '1440x900',
            criterion: 'MCP 工具风险说明',
            severity: 'P2',
            summary: '点击展开工具后缺少中文风险说明。',
            userAction: '点击「展开工具」查看外部 MCP 工具表',
            expectedBehavior: 'qa_health_ping 工具表应提供中文风险分级说明。',
            actualBehavior: '页面列出了 "qa_health_ping"，但缺少 "只读/写入风险" 说明。',
            evidenceCallIds: ['click-refresh-only', 'snap-cap-post', 'shot-cap'],
            snapshotCallId: 'snap-cap-post',
            screenshotCallId: 'shot-cap',
            screenshotSha256: capSha,
          },
          // 4. Positive control: accurately citing the single recorded click target 「刷新列表」 -> verifiedFindings
          {
            id: 'F002-EXACT-RECORDED-ACTION-OK',
            page: '#/ops/capabilities',
            viewport: '1440x900',
            criterion: 'MCP 工具风险说明',
            severity: 'P2',
            summary: '刷新列表后工具行仍缺少中文风险说明。',
            userAction: '点击「刷新列表」检查外部 MCP 工具表',
            expectedBehavior: 'qa_health_ping 工具表应提供中文风险分级说明。',
            actualBehavior: '点击「刷新列表」后页面列出了 "qa_health_ping"，但缺少 "只读/写入风险" 说明。',
            evidenceCallIds: ['click-refresh-only', 'snap-cap-post', 'shot-cap'],
            snapshotCallId: 'snap-cap-post',
            screenshotCallId: 'shot-cap',
            screenshotSha256: capSha,
          },
        ],
        recordedCalls,
        savedScreenshots,
        requireBracketedScreenshots: true,
      });

      expect(review.rejectedFindings).toHaveLength(0);
      expect(review.verifiedFindings.map((f) => f.id)).toEqual(['F002-EXACT-RECORDED-ACTION-OK']);
      expect(review.needsHumanReviewFindings.map((h) => h.finding.id)).toEqual([
        'F002-UNRESOLVED-NONEXISTENT-TARGET',
        'F002-PARTIAL-MULTI-ACTION',
        'F002-ARBITRARY-JSON-ARGS-REJECTED',
      ]);
      expect(
        review.needsHumanReviewFindings
          .find((h) => h.finding.id === 'F002-UNRESOLVED-NONEXISTENT-TARGET')
          ?.humanReviewReasons.join(' | '),
      ).toMatch(/could not be resolved against recorded episode MCP actions/i);
      expect(
        review.needsHumanReviewFindings
          .find((h) => h.finding.id === 'F002-PARTIAL-MULTI-ACTION')
          ?.humanReviewReasons.join(' | '),
      ).toMatch(/do not match all material interactions.*展开工具/i);
      expect(
        review.needsHumanReviewFindings
          .find((h) => h.finding.id === 'F002-ARBITRARY-JSON-ARGS-REJECTED')
          ?.humanReviewReasons.join(' | '),
      ).toMatch(/do not match all material interactions.*展开工具/i);
    } finally {
      await rm(tmpDir, { recursive: true, force: true }).catch(() => undefined);
    }
  });

  it('enforces exact canonical pageKey matching and navigation episode boundaries across click URL changes and navigate_back (Batch 3 F-003)', async () => {
    const tmpDir = await mkdtemp(join(tmpdir(), 'opc-qa-b3-f003-'));
    try {
      const historyPngPath = join(tmpDir, 'shot-approvals-history.png');
      const approvalsReturnPngPath = join(tmpDir, 'shot-approvals-return.png');
      const backReturnPngPath = join(tmpDir, 'shot-system-back.png');
      await writeFile(historyPngPath, validPngBytes);
      await writeFile(approvalsReturnPngPath, Buffer.concat([validPngBytes, Buffer.from([0x31])]));
      await writeFile(backReturnPngPath, Buffer.concat([validPngBytes, Buffer.from([0x32])]));
      const historySha = computePngSha256Hex(await readFile(historyPngPath));
      const approvalsReturnSha = computePngSha256Hex(await readFile(approvalsReturnPngPath));
      const backReturnSha = computePngSha256Hex(await readFile(backReturnPngPath));

      const approvalsSnap = [
        '- Page URL: http://127.0.0.1:4100/#/approvals',
        '- Page Title: OPC OS',
        '- main [ref=e1]:',
        '  - heading "待我审批" [level=1] [ref=e2]',
        '  - tab "待处理" [selected] [ref=e3]',
        '  - tab "审批历史" [ref=e4]',
        '  - button "展开核对" [ref=e5]',
      ].join('\n');
      const approvalsHistorySnap = [
        '- Page URL: http://127.0.0.1:4100/#/approvals?tab=history',
        '- Page Title: OPC OS',
        '- main [ref=e1]:',
        '  - heading "待我审批" [level=1] [ref=e2]',
        '  - tab "待处理" [ref=e3]',
        '  - tab "审批历史" [selected] [ref=e4]',
        '  - status [ref=e5]: 待办队列已清空',
        '  - button "查看归档详情" [ref=e6]',
      ].join('\n');
      const systemSnap = [
        '- Page URL: http://127.0.0.1:4100/#/ops/system',
        '- Page Title: OPC OS',
        '- main [ref=e20]:',
        '  - heading "系统运维（System Operations）" [level=2] [ref=e21]',
        '  - tab "Replay & DR Reliability" [selected] [ref=e22]',
        '  - button "Fence Old Site" [ref=e23]',
      ].join('\n');

      // Direct unit check on requireExactPageKey: #/approvals and bare label MUST NOT match #/approvals?tab=history
      const historyBoundShot: BoundQaScreenshot = {
        callId: 'shot-history',
        path: historyPngPath,
        byteLength: validPngBytes.byteLength,
        mimeType: 'image/png',
        sha256: historySha,
        snapshotCallId: 'snap-history',
        snapshotText: approvalsHistorySnap,
        mainContentHash: computeNormalizedMainContentHash(approvalsHistorySnap),
        url: 'http://127.0.0.1:4100/#/approvals?tab=history',
        pageKey: '#/approvals?tab=history',
        hashRoute: '#/approvals',
        routeId: 'approvals',
        title: 'OPC OS',
        viewport: '1440x900',
        contentVerified: true,
        matchedLandmark: 'heading "待我审批"',
        bindingConfidence: 'bracketed',
      };
      expect(
        doesFindingPageMatchBoundScreenshot('#/approvals', historyBoundShot, {
          requireExactPageKey: true,
        }),
      ).toBe(false);
      expect(
        doesFindingPageMatchBoundScreenshot('待我审批', historyBoundShot, {
          requireExactPageKey: true,
        }),
      ).toBe(false);
      expect(
        doesFindingPageMatchBoundScreenshot('#/approvals?tab=history', historyBoundShot, {
          requireExactPageKey: true,
        }),
      ).toBe(true);

      const recordedCalls: RecordedMcpCallEntry[] = [
        // Visit 1: #/approvals
        makeRecordedCall({
          callId: 'nav-approvals-1',
          toolName: 'mcp.qa_browser.browser_navigate',
          arguments: { url: 'http://127.0.0.1:4100/#/approvals' },
        }),
        makeRecordedCall({
          callId: 'snap-approvals-visit1',
          toolName: 'mcp.qa_browser.browser_snapshot',
          outputText: approvalsSnap,
        }),
        // Click switches URL to #/approvals?tab=history (episode boundary via - Page URL:)
        makeRecordedCall({
          callId: 'click-tab-history',
          toolName: 'mcp.qa_browser.browser_click',
          arguments: { target: 'e4', element: '审批历史' },
          outputText: '- Page URL: http://127.0.0.1:4100/#/approvals?tab=history\n- Page Title: OPC OS',
        }),
        makeRecordedCall({
          callId: 'snap-history',
          toolName: 'mcp.qa_browser.browser_snapshot',
          outputText: approvalsHistorySnap,
        }),
        makeRecordedCall({
          callId: 'shot-history',
          toolName: 'mcp.qa_browser.browser_take_screenshot',
          capturedImageCount: 1,
          preScreenshotSnapshotText: approvalsHistorySnap,
          postScreenshotSnapshotText: approvalsHistorySnap,
          autoPreSnapshotContentHash: computeNormalizedMainContentHash(approvalsHistorySnap),
          autoPostSnapshotContentHash: computeNormalizedMainContentHash(approvalsHistorySnap),
        }),
        // Click returns URL back to #/approvals (second distinct visit episode!)
        makeRecordedCall({
          callId: 'click-tab-pending',
          toolName: 'mcp.qa_browser.browser_click',
          arguments: { target: 'e3', element: '待处理' },
          outputText: '- Page URL: http://127.0.0.1:4100/#/approvals\n- Page Title: OPC OS',
        }),
        makeRecordedCall({
          callId: 'snap-approvals-visit2',
          toolName: 'mcp.qa_browser.browser_snapshot',
          outputText: approvalsSnap,
        }),
        makeRecordedCall({
          callId: 'shot-approvals-visit2',
          toolName: 'mcp.qa_browser.browser_take_screenshot',
          capturedImageCount: 1,
          preScreenshotSnapshotText: approvalsSnap,
          postScreenshotSnapshotText: approvalsSnap,
          autoPreSnapshotContentHash: computeNormalizedMainContentHash(approvalsSnap),
          autoPostSnapshotContentHash: computeNormalizedMainContentHash(approvalsSnap),
        }),
        // System visit 1 -> browser_navigate_back -> System visit 2
        makeRecordedCall({
          callId: 'nav-system-1',
          toolName: 'mcp.qa_browser.browser_navigate',
          arguments: { url: 'http://127.0.0.1:4100/#/ops/system' },
        }),
        makeRecordedCall({
          callId: 'snap-system-visit1',
          toolName: 'mcp.qa_browser.browser_snapshot',
          outputText: systemSnap,
        }),
        makeRecordedCall({
          callId: 'nav-back-to-system',
          toolName: 'mcp.qa_browser.browser_navigate_back',
          outputText: '- Page URL: http://127.0.0.1:4100/#/ops/system\n- Page Title: OPC OS',
        }),
        makeRecordedCall({
          callId: 'snap-system-visit2',
          toolName: 'mcp.qa_browser.browser_snapshot',
          outputText: systemSnap,
        }),
        makeRecordedCall({
          callId: 'shot-system-visit2',
          toolName: 'mcp.qa_browser.browser_take_screenshot',
          capturedImageCount: 1,
          preScreenshotSnapshotText: systemSnap,
          postScreenshotSnapshotText: systemSnap,
          autoPreSnapshotContentHash: computeNormalizedMainContentHash(systemSnap),
          autoPostSnapshotContentHash: computeNormalizedMainContentHash(systemSnap),
        }),
      ];

      const savedScreenshots = [
        {
          callId: 'shot-history',
          path: historyPngPath,
          byteLength: validPngBytes.byteLength,
          mimeType: 'image/png' as const,
          sha256: historySha,
        },
        {
          callId: 'shot-approvals-visit2',
          path: approvalsReturnPngPath,
          byteLength: validPngBytes.byteLength + 1,
          mimeType: 'image/png' as const,
          sha256: approvalsReturnSha,
        },
        {
          callId: 'shot-system-visit2',
          path: backReturnPngPath,
          byteLength: validPngBytes.byteLength + 1,
          mimeType: 'image/png' as const,
          sha256: backReturnSha,
        },
      ];

      const review = await reviewQaFindingsIndependently({
        rawCandidates: [
          // 1. Claiming #/approvals against #/approvals?tab=history bound capture -> rejectedFindings!
          {
            id: 'F003-WRONG-QUERY-PAGEKEY',
            page: '#/approvals',
            viewport: '1440x900',
            criterion: '审批历史页筛选提示',
            severity: 'P2',
            summary: '审批历史页缺少导出归档按钮。',
            userAction: '静态检查 #/approvals?tab=history 审批历史视图',
            expectedBehavior: '「查看归档详情」工具栏应提供清晰的操作说明。',
            actualBehavior: '页面展示了 "查看归档详情" 按钮，但缺少 "批量导出归档" 入口。',
            evidenceCallIds: ['snap-history', 'shot-history'],
            snapshotCallId: 'snap-history',
            screenshotCallId: 'shot-history',
            screenshotSha256: historySha,
          },
          // 2. Citing evidenceCallId from prior visit to #/approvals separated by browser_click (- Page URL: change) -> rejectedFindings!
          {
            id: 'F003-PRIOR-EPISODE-ACROSS-CLICK-URL',
            page: '#/approvals',
            viewport: '1440x900',
            criterion: '待我审批页筛选提示',
            severity: 'P2',
            summary: '跨访问周期借用首次访问的 snapshotCallId。',
            userAction: '静态检查 #/approvals 待处理视图',
            expectedBehavior: '「展开核对」区域应提供清晰的操作说明。',
            actualBehavior: '页面展示了 "展开核对" 按钮，但缺少 "批量驳回" 入口。',
            evidenceCallIds: ['snap-approvals-visit1', 'snap-approvals-visit2', 'shot-approvals-visit2'],
            snapshotCallId: 'snap-approvals-visit2',
            screenshotCallId: 'shot-approvals-visit2',
            screenshotSha256: approvalsReturnSha,
          },
          // 3. Citing evidenceCallId from prior visit separated by browser_navigate_back -> rejectedFindings!
          {
            id: 'F003-PRIOR-EPISODE-ACROSS-NAVIGATE-BACK',
            page: '#/ops/system',
            viewport: '1440x900',
            criterion: '灾难恢复风险提示',
            severity: 'P2',
            summary: '跨 browser_navigate_back 边界借用先前访问的 snapshotCallId。',
            userAction: '静态检查 #/ops/system 页面按钮与风险提示',
            expectedBehavior: 'Fence Old Site 按钮旁应提供明确的脑裂风险警告。',
            actualBehavior: '页面展示了 "Fence Old Site" 按钮，但缺少 "脑裂" 风险警告说明。',
            evidenceCallIds: ['snap-system-visit1', 'snap-system-visit2', 'shot-system-visit2'],
            snapshotCallId: 'snap-system-visit2',
            screenshotCallId: 'shot-system-visit2',
            screenshotSha256: backReturnSha,
          },
          // 4. Positive control: exact canonical pageKey #/approvals?tab=history + same-episode evidence -> verifiedFindings!
          {
            id: 'F003-EXACT-PAGEKEY-AND-EPISODE-OK',
            page: '#/approvals?tab=history',
            viewport: '1440x900',
            criterion: '审批历史页筛选提示',
            severity: 'P2',
            summary: '审批历史页缺少批量导出归档入口。',
            userAction: '静态检查 #/approvals?tab=history 审批历史视图',
            expectedBehavior: '「查看归档详情」区域应提供清晰的操作说明。',
            actualBehavior: '页面展示了 "查看归档详情" 按钮，但缺少 "批量导出归档" 入口。',
            evidenceCallIds: ['snap-history', 'shot-history'],
            snapshotCallId: 'snap-history',
            screenshotCallId: 'shot-history',
            screenshotSha256: historySha,
          },
        ],
        recordedCalls,
        savedScreenshots,
        requireBracketedScreenshots: true,
      });

      expect(review.verifiedFindings.map((f) => f.id)).toEqual(['F003-EXACT-PAGEKEY-AND-EPISODE-OK']);
      expect(review.needsHumanReviewFindings).toHaveLength(0);
      expect(review.rejectedFindings.map((r) => r.findingId)).toEqual([
        'F003-WRONG-QUERY-PAGEKEY',
        'F003-PRIOR-EPISODE-ACROSS-CLICK-URL',
        'F003-PRIOR-EPISODE-ACROSS-NAVIGATE-BACK',
      ]);
      expect(
        review.rejectedFindings
          .find((r) => r.findingId === 'F003-WRONG-QUERY-PAGEKEY')
          ?.rejectionReasons.join(' | '),
      ).toMatch(/does not match bound screenshot.*#\/approvals\?tab=history/i);
      expect(
        review.rejectedFindings
          .find((r) => r.findingId === 'F003-PRIOR-EPISODE-ACROSS-CLICK-URL')
          ?.rejectionReasons.join(' | '),
      ).toMatch(/prior navigation episode/i);
      expect(
        review.rejectedFindings
          .find((r) => r.findingId === 'F003-PRIOR-EPISODE-ACROSS-NAVIGATE-BACK')
          ?.rejectionReasons.join(' | '),
      ).toMatch(/prior navigation episode/i);
    } finally {
      await rm(tmpDir, { recursive: true, force: true }).catch(() => undefined);
    }
  });

  it('never falls back to raw runResult.findings in runAiBrowserQaSuite when both findingReview and verifiedFindings are omitted (Batch 3 F-004)', async () => {
    const outDir = await mkdtemp(join(tmpdir(), 'opc-qa-b3-f004-'));
    try {
      const rawUnreviewedFinding = {
        id: 'F004-RAW-UNREVIEWED-SHOULD-NOT-LEAK',
        page: '#/ops/models',
        viewport: '1440x900',
        criterion: '未审查原始缺陷',
        severity: 'P1' as const,
        summary: '缺少独立审查结果时不得回退采信原始 findings。',
        userAction: '静态检查 #/ops/models',
        expectedBehavior: '应提供清晰单位说明。',
        actualBehavior: '原始未审查条目。',
        evidenceCallIds: ['snap-1', 'shot-1'],
        snapshotCallId: 'snap-1',
        screenshotCallId: 'shot-1',
        screenshotSha256: 'b'.repeat(64),
        screenshotPath: join(outDir, 'goal-J', 'shot-1.png'),
      };

      const suite = await runAiBrowserQaSuite({
        outputDir: outDir,
        goals: ['J'],
        liveVision: true,
        maxBudgetMicroUsd: 500_000n,
        runSingleSession: async () => ({
          mode: 'live-multimodal',
          modelId: 'codex/gpt-6.2-sol',
          goalId: 'J',
          goalPrompt: 'Goal J',
          harnessStatus: 'SUBMITTED_FOR_VERIFICATION',
          stepResultId: 'sr-f004',
          artifactId: 'art-f004',
          storageRef: 'art/f004',
          contentHash: 'hash-f004',
          verifiedArtifactBytes: 120,
          visitedPages: ['#/ops/models'],
          observedPages: [],
          toolCalls: [],
          savedScreenshots: [],
          // Custom runner returns raw findings while omitting BOTH `findingReview` and `verifiedFindings`
          findings: [rawUnreviewedFinding],
          goalVerification: { passed: true, checks: [], failureReasons: [] },
          spendMicroUsd: '5000',
          billingUnresolved: false,
          spendCapExceeded: false,
          proxyStats: { allowedCount: 1, deniedCount: 0 },
          tokenLeaked: false,
        }),
      });

      expect(suite.suiteStatus).toBe('PASSED');
      expect(suite.findings).toEqual([]);
      expect(suite.goalOutcomes[0]?.findingsCount).toBe(0);
      expect(suite.findingReviewSummary).toEqual({
        reviewerType: 'deterministic-evidence-auditor',
        totalCandidates: 0,
        verifiedCount: 0,
        needsHumanReviewCount: 0,
        rejectedCount: 0,
      });

      const summaryMd = await readFile(join(outDir, 'ai-ux-suite-summary.md'), 'utf8');
      expect(summaryMd).not.toContain('F004-RAW-UNREVIEWED-SHOULD-NOT-LEAK');
      const reviewedJson = JSON.parse(
        await readFile(join(outDir, 'ai-ux-reviewed-findings.json'), 'utf8'),
      ) as {
        readonly totalCandidates: number;
        readonly verifiedCount: number;
        readonly verifiedFindings: readonly unknown[];
      };
      expect(reviewedJson.totalCandidates).toBe(0);
      expect(reviewedJson.verifiedCount).toBe(0);
      expect(reviewedJson.verifiedFindings).toEqual([]);
      const reviewedMd = await readFile(join(outDir, 'ai-ux-reviewed-findings.md'), 'utf8');
      expect(reviewedMd).not.toContain('F004-RAW-UNREVIEWED-SHOULD-NOT-LEAK');
    } finally {
      await rm(outDir, { recursive: true, force: true }).catch(() => undefined);
    }
  });

  it('enforces polarity-aware control state checks, independent expectedBehavior grounding, chronological interaction order, and strict capture-index cutoffs (Batch 3 R2 F-001, F-002, F-003)', async () => {
    const outDir = await mkdtemp(join(tmpdir(), 'opc-qa-b3-r2-'));
    try {
      const pngBytes = Buffer.from(
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2dIAAAAASUVORK5CYII=',
        'base64',
      );
      const pngPath = join(outDir, 'r2-cap.png');
      await writeFile(pngPath, pngBytes);
      const pngSha = createHash('sha256').update(pngBytes).digest('hex');

      const capsSnap = [
        '- Page URL: http://127.0.0.1:4100/#/ops/capabilities',
        '- Page Title: OPC OS — Founder Console v1.3',
        '- main [ref=e1]:',
        '  - heading "能力注册表与外部 MCP（Capabilities & Skills）" [level=2]',
        '  - button "Export report" [ref=b1]',
        '  - button "展开工具列表" [ref=b2]',
        '  - button "刷新列表" [ref=b3]',
      ].join('\n');

      // Case 1 (F-001): Enabled "Export report" button claimed "not clickable" or demanding an uncorroborated confirmation dialog MUST route to Needs Human Review
      const f001Calls: RecordedMcpCallEntry[] = [
        {
          callId: 'r2-snap-1',
          toolName: 'mcp.qa_browser.browser_snapshot',
          arguments: {},
          durationMs: 5,
          outerIsError: false,
          remoteIsError: false,
          rejectedByPolicy: false,
          thrownError: null,
          capturedImageCount: 0,
          outputText: capsSnap,
        },
        {
          callId: 'r2-shot-1',
          toolName: 'mcp.qa_browser.browser_take_screenshot',
          arguments: {},
          durationMs: 8,
          outerIsError: false,
          remoteIsError: false,
          rejectedByPolicy: false,
          thrownError: null,
          capturedImageCount: 1,
          outputText: '',
          preScreenshotSnapshotText: capsSnap,
          postScreenshotSnapshotText: capsSnap,
        },
      ];
      const f001Shots: SavedQaScreenshot[] = [
        {
          callId: 'r2-shot-1',
          path: pngPath,
          byteLength: pngBytes.byteLength,
          mimeType: 'image/png',
          sha256: pngSha,
        },
      ];
      const f001Res = await reviewQaFindingsIndependently({
        rawCandidates: [
          {
            id: 'R2-F001-NEGATED-CLICKABLE',
            page: '#/ops/capabilities',
            viewport: '1440x900',
            criterion: '交互控件可用性',
            severity: 'P2',
            summary: 'Export report button is not clickable.',
            userAction: '静态检查 #/ops/capabilities 顶部操作按钮',
            expectedBehavior: 'Export report button must be clickable and enabled.',
            actualBehavior: 'Export report button is not clickable on the capabilities page.',
            evidenceCallIds: ['r2-snap-1', 'r2-shot-1'],
            snapshotCallId: 'r2-snap-1',
            screenshotCallId: 'r2-shot-1',
            screenshotSha256: pngSha,
          },
          {
            id: 'R2-F001-UNCORROBORATED-CONFIRM',
            page: '#/ops/capabilities',
            viewport: '1440x900',
            criterion: '安全确认护栏',
            severity: 'P2',
            summary: 'Export report button lacks a confirmation dialog.',
            userAction: '静态检查 #/ops/capabilities 操作按钮',
            expectedBehavior: 'Export report button must display a confirmation dialog before running.',
            actualBehavior: 'Export report button is still clickable without confirmation.',
            evidenceCallIds: ['r2-snap-1', 'r2-shot-1'],
            snapshotCallId: 'r2-snap-1',
            screenshotCallId: 'r2-shot-1',
            screenshotSha256: pngSha,
          },
        ],
        recordedCalls: f001Calls,
        savedScreenshots: f001Shots,
        requireBracketedScreenshots: true,
      });
      expect(f001Res.verifiedFindings).toHaveLength(0);
      expect(f001Res.needsHumanReviewFindings).toHaveLength(2);

      // Case 2 (F-002): Trace expands tools (idx 1) then refreshes list (idx 2); reverse-order claim ("刷新列表" then "展开工具列表") MUST route to Needs Human Review, while true chronological order passes!
      const f002Calls: RecordedMcpCallEntry[] = [
        {
          callId: 'ord-snap-0',
          toolName: 'mcp.qa_browser.browser_snapshot',
          arguments: {},
          durationMs: 5,
          outerIsError: false,
          remoteIsError: false,
          rejectedByPolicy: false,
          thrownError: null,
          capturedImageCount: 0,
          outputText: capsSnap,
        },
        {
          callId: 'ord-click-expand',
          toolName: 'mcp.qa_browser.browser_click',
          arguments: { target: 'b2', element: '展开工具列表' },
          durationMs: 6,
          outerIsError: false,
          remoteIsError: false,
          rejectedByPolicy: false,
          thrownError: null,
          capturedImageCount: 0,
          outputText: '',
        },
        {
          callId: 'ord-click-refresh',
          toolName: 'mcp.qa_browser.browser_click',
          arguments: { target: 'b3', element: '刷新列表' },
          durationMs: 6,
          outerIsError: false,
          remoteIsError: false,
          rejectedByPolicy: false,
          thrownError: null,
          capturedImageCount: 0,
          outputText: '',
        },
        {
          callId: 'ord-shot-3',
          toolName: 'mcp.qa_browser.browser_take_screenshot',
          arguments: {},
          durationMs: 8,
          outerIsError: false,
          remoteIsError: false,
          rejectedByPolicy: false,
          thrownError: null,
          capturedImageCount: 1,
          outputText: '',
          preScreenshotSnapshotText: capsSnap,
          postScreenshotSnapshotText: capsSnap,
        },
      ];
      const f002Shots: SavedQaScreenshot[] = [
        {
          callId: 'ord-shot-3',
          path: pngPath,
          byteLength: pngBytes.byteLength,
          mimeType: 'image/png',
          sha256: pngSha,
        },
      ];
      const f002Res = await reviewQaFindingsIndependently({
        rawCandidates: [
          {
            id: 'R2-F002-REVERSE-ORDER',
            page: '#/ops/capabilities',
            viewport: '1440x900',
            criterion: '交互顺序核验',
            severity: 'P2',
            summary: '先刷新再展开后仍缺少导出说明。',
            userAction: '先点击「刷新列表」再点击「展开工具列表」',
            expectedBehavior: '「展开工具列表」旁应提供清晰的风险说明与导出提示。',
            actualBehavior: '页面展示了「展开工具列表」按钮，但缺少「批量导出清单」操作入口。',
            evidenceCallIds: ['ord-snap-0', 'ord-click-expand', 'ord-click-refresh', 'ord-shot-3'],
            snapshotCallId: 'ord-shot-3',
            screenshotCallId: 'ord-shot-3',
            screenshotSha256: pngSha,
          },
          {
            id: 'R2-F002-TRUE-ORDER',
            page: '#/ops/capabilities',
            viewport: '1440x900',
            criterion: '交互顺序核验',
            severity: 'P2',
            summary: '先展开再刷新后仍缺少导出说明。',
            userAction: '先点击「展开工具列表」再点击「刷新列表」',
            expectedBehavior: '「展开工具列表」旁应提供清晰的风险说明与导出提示。',
            actualBehavior: '页面展示了「展开工具列表」按钮，但缺少「批量导出清单」操作入口。',
            evidenceCallIds: ['ord-snap-0', 'ord-click-expand', 'ord-click-refresh', 'ord-shot-3'],
            snapshotCallId: 'ord-shot-3',
            screenshotCallId: 'ord-shot-3',
            screenshotSha256: pngSha,
          },
        ],
        recordedCalls: f002Calls,
        savedScreenshots: f002Shots,
        requireBracketedScreenshots: true,
      });
      expect(f002Res.verifiedFindings.map((f) => f.id)).toEqual(['R2-F002-TRUE-ORDER']);
      expect(f002Res.needsHumanReviewFindings.map((f) => f.finding.id)).toEqual([
        'R2-F002-REVERSE-ORDER',
      ]);
      expect(
        f002Res.needsHumanReviewFindings[0]?.humanReviewReasons.join(' | '),
      ).toMatch(/chronological order/i);

      // Case 3 (F-003): A following explicit snapshot MUST NOT become boundShot.snapshotCallId and citing it in evidenceCallIds MUST BE REJECTED!
      const f003Calls: RecordedMcpCallEntry[] = [
        {
          callId: 'f3-shot-0',
          toolName: 'mcp.qa_browser.browser_take_screenshot',
          arguments: {},
          durationMs: 8,
          outerIsError: false,
          remoteIsError: false,
          rejectedByPolicy: false,
          thrownError: null,
          capturedImageCount: 1,
          outputText: '',
          preScreenshotSnapshotText: capsSnap,
          postScreenshotSnapshotText: capsSnap,
        },
        {
          callId: 'f3-later-snap-1',
          toolName: 'mcp.qa_browser.browser_snapshot',
          arguments: {},
          durationMs: 5,
          outerIsError: false,
          remoteIsError: false,
          rejectedByPolicy: false,
          thrownError: null,
          capturedImageCount: 0,
          outputText: capsSnap,
        },
      ];
      const f003Shots: SavedQaScreenshot[] = [
        {
          callId: 'f3-shot-0',
          path: pngPath,
          byteLength: pngBytes.byteLength,
          mimeType: 'image/png',
          sha256: pngSha,
        },
      ];
      const f003Corr = correlateLiveObservedPagesAndScreenshots({
        recordedCalls: f003Calls,
        savedScreenshots: f003Shots,
        requireBracketedScreenshots: true,
      });
      expect(f003Corr.boundScreenshotsByCallId.get('f3-shot-0')?.snapshotCallId).toBe('f3-shot-0');

      const f003Res = await reviewQaFindingsIndependently({
        rawCandidates: [
          {
            id: 'R2-F003-LATER-SNAPSHOT-CITED',
            page: '#/ops/capabilities',
            viewport: '1440x900',
            criterion: '时间顺序截断校验',
            severity: 'P2',
            summary: '引用截图之后的快照必须被拒绝。',
            userAction: '静态检查 #/ops/capabilities 操作按钮',
            expectedBehavior: '「展开工具列表」旁应提供清晰的风险说明与导出提示。',
            actualBehavior: '页面展示了「展开工具列表」按钮，但缺少「批量导出清单」操作入口。',
            evidenceCallIds: ['f3-shot-0', 'f3-later-snap-1'],
            snapshotCallId: 'f3-shot-0',
            screenshotCallId: 'f3-shot-0',
            screenshotSha256: pngSha,
          },
        ],
        recordedCalls: f003Calls,
        savedScreenshots: f003Shots,
        requireBracketedScreenshots: true,
      });
      expect(f003Res.verifiedFindings).toHaveLength(0);
      expect(f003Res.rejectedFindings).toHaveLength(1);
      expect(f003Res.rejectedFindings[0]?.rejectionReasons.join(' | ')).toMatch(/AFTER cited capture/i);
    } finally {
      await rm(outDir, { recursive: true, force: true }).catch(() => undefined);
    }
  });
});
