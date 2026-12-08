import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { createServer, request as httpRequest } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  HttpModelGateway,
  MAGPIE_CODEX_MODELS,
  buildPricingMapFromCatalog,
  type McpGatewayPort,
  type McpToolCallRequest,
  type McpToolDescriptor,
  type ModelGatewayPort,
  type ModelStreamEvent,
} from '../../packages/gateway/src/index.js';
import type { CommandBus } from '../../packages/kernel/src/index.js';
import {
  companyId,
  envelopeId,
  nonNegativeMicroUsd,
  principalId,
  stepId,
  taskId,
} from '../../packages/shared/src/index.js';
import {
  assertAllObservedPagesVerifiedWithScreenshots,
  evaluateDeterministicSnapshotUxRules,
  formatDiscoveredToolDescriptorsForPrompt,
  parseAccessibilitySnapshotElements,
  parseAndValidateLiveQaOutput,
  parseSnapshotPageInfo,
  runAiBrowserQaSession,
  toPortablePath,
  verifyObservedRouteMainContent,
  type ObservedVisitedPage,
} from '../../scripts/ai-browser-qa.js';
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
        outputText: 'snapshot',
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

    // 1. Valid live findings referencing real callIds + saved PNG path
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
        outputText: 'snapshot',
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
});
