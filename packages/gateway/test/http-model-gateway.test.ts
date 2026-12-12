import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { OpcError, nonNegativeMicroUsd } from '@opc/shared';
import {
  HttpModelGateway,
  MAGPIE_CODEX_MODELS,
  buildPricingMapFromCatalog,
  fetchOpenAiModelsCatalog,
  type ModelCatalogEntry,
  type ModelGatewayPort,
  type ModelStreamEvent,
} from '../src/index.js';
import {
  createProductionServerDepsFromEnv,
  type ProductionServerEnvOverrides,
} from '../../../apps/server/src/index.js';

interface RecordedHttpRequest {
  readonly method: string | undefined;
  readonly url: string | undefined;
  readonly headers: IncomingMessage['headers'];
  readonly bodyText: string;
}

async function startLoopbackServer(
  handler: (req: IncomingMessage, res: ServerResponse, bodyText: string) => void | Promise<void>,
): Promise<{
  readonly baseUrl: string;
  readonly requests: RecordedHttpRequest[];
  readonly close: () => Promise<void>;
}> {
  const requests: RecordedHttpRequest[] = [];
  const server: Server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => {
      chunks.push(chunk);
    });
    req.on('end', () => {
      const bodyText = Buffer.concat(chunks).toString('utf8');
      requests.push({
        method: req.method,
        url: req.url,
        headers: req.headers,
        bodyText,
      });
      void Promise.resolve(handler(req, res, bodyText)).catch(() => {
        if (!res.destroyed) {
          res.destroy();
        }
      });
    });
  });

  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve());
  });

  const address = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${address.port}/v1`;

  return {
    baseUrl,
    requests,
    close: async () => {
      server.closeAllConnections?.();
      await new Promise<void>((resolve, reject) => {
        server.close((err) => {
          if (err !== undefined) {
            reject(err);
            return;
          }
          resolve();
        });
      });
    },
  };
}

describe('HttpModelGateway', () => {
  let activeClose: (() => Promise<void>) | undefined;

  afterEach(async () => {
    if (activeClose !== undefined) {
      await activeClose();
      activeClose = undefined;
    }
  });

  it('streams multi-chunk UTF-8 SSE responses, tolerates "error": null, and computes exact BigInt ceiling cost', async () => {
    const server = await startLoopbackServer((_req, res) => {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache',
      });

      // Split a multi-byte UTF-8 Chinese character ('世' = E4 B8 96) right across two chunks
      const firstLine = Buffer.from(
        'data: {"id":"1","choices":[{"delta":{"content":"你好"}}],"error":null}\n\n',
        'utf8',
      );
      const splitPrefix = Buffer.from('data: {"id":"2","choices":[{"delta":{"content":"', 'utf8');
      const chineseChar = Buffer.from('世界', 'utf8'); // 6 bytes
      const splitSuffix = Buffer.from('"}}],"error":null}\n\n', 'utf8');

      res.write(firstLine);
      res.write(Buffer.concat([splitPrefix, chineseChar.subarray(0, 2)]));
      setTimeout(() => {
        res.write(Buffer.concat([chineseChar.subarray(2), splitSuffix]));
        res.write(
          'data: {"id":"3","choices":[{"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":3,"completion_tokens":5},"error":null}\n\n',
        );
        res.write('data: [DONE]\n\n');
        res.end();
      }, 10);
    });
    activeClose = server.close;

    const gateway = new HttpModelGateway({
      baseUrl: server.baseUrl,
      apiKey: 'sk-secret-do-not-leak',
      defaultModel: 'gpt-4o-mini',
      pricingByModel: {
        'gpt-4o-mini': {
          // 1_500_000 micro-USD per 1M input tokens; 3 tokens => ceil(4_500_000 / 1_000_000) = 5n
          inputMicroUsdPerMillion: 1_500_000n,
          // 2_100_000 micro-USD per 1M output tokens; 5 tokens => ceil(10_500_000 / 1_000_000) = 11n
          outputMicroUsdPerMillion: 2_100_000n,
        },
      },
    });

    const port: ModelGatewayPort = gateway;
    expect(port.describe().modelId).toBe('gpt-4o-mini');
    expect(port.describe().supportsStreaming).toBe(true);

    const events: ModelStreamEvent[] = [];
    for await (const event of port.invokeStream({
      requestId: 'req-utf8',
      messages: [{ role: 'user', content: 'Say hello in Chinese' }],
    })) {
      events.push(event);
    }

    expect(server.requests).toHaveLength(1);
    const recorded = server.requests[0];
    expect(recorded?.method).toBe('POST');
    expect(recorded?.url).toBe('/v1/chat/completions');
    expect(recorded?.headers['authorization']).toBe('Bearer sk-secret-do-not-leak');

    const sentPayload = JSON.parse(recorded?.bodyText ?? '{}') as Record<string, unknown>;
    expect(sentPayload['stream']).toBe(true);
    expect(sentPayload['stream_options']).toEqual({ include_usage: true });
    expect(sentPayload['model']).toBe('gpt-4o-mini');

    const chunks = events
      .filter((e): e is Extract<ModelStreamEvent, { type: 'chunk' }> => e.type === 'chunk')
      .map((e) => e.delta);
    expect(chunks).toEqual(['你好', '世界']);

    const done = events.find(
      (e): e is Extract<ModelStreamEvent, { type: 'done' }> => e.type === 'done',
    );
    expect(done).toBeDefined();
    expect(done?.fullText).toBe('你好世界');
    expect(done?.finishReason).toBe('stop');
    expect(done?.usage.inputTokens).toBe(3);
    expect(done?.usage.outputTokens).toBe(5);
    expect(done?.usage.costMicroUsd).toBe(nonNegativeMicroUsd(16n));
    expect(typeof done?.usage.costMicroUsd).toBe('bigint');
  });

  it('rejects non-null SSE {"error": ...} payloads without leaking apiKey', async () => {
    const secretKey = 'sk-super-secret-token-999';
    const server = await startLoopbackServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
      res.write('data: {"id":"1","choices":[{"delta":{"content":"partial"}}]}\n\n');
      res.write('data: {"error":{"message":"Upstream failure","type":"server_error"}}\n\n');
      res.end();
    });
    activeClose = server.close;

    const gateway = new HttpModelGateway({
      baseUrl: server.baseUrl,
      apiKey: secretKey,
      defaultModel: 'test-model',
      pricingByModel: {
        'test-model': {
          inputMicroUsdPerMillion: 1_000_000n,
          outputMicroUsdPerMillion: 1_000_000n,
        },
      },
    });

    let caught: unknown;
    try {
      for await (const _event of gateway.invokeStream({
        requestId: 'req-sse-err',
        messages: [{ role: 'user', content: 'hi' }],
      })) {
        // consume
      }
    } catch (err: unknown) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(OpcError);
    expect((caught as OpcError).code).toBe('UNKNOWN_EXTERNAL_EFFECT');
    expect(JSON.stringify(caught)).not.toContain(secretKey);
    expect((caught as Error).message).not.toContain(secretKey);
  });

  it('throws OpcError(UNKNOWN_EXTERNAL_EFFECT) if socket drops mid-stream after partial content', async () => {
    const server = await startLoopbackServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
      res.write('data: {"id":"1","choices":[{"delta":{"content":"part-1"}}]}\n\n');
      setTimeout(() => {
        res.destroy();
      }, 15);
    });
    activeClose = server.close;

    const gateway = new HttpModelGateway({
      baseUrl: server.baseUrl,
      apiKey: 'sk-drop-key',
      defaultModel: 'test-model',
      pricingByModel: {
        'test-model': {
          inputMicroUsdPerMillion: 1_000_000n,
          outputMicroUsdPerMillion: 1_000_000n,
        },
      },
    });

    const received: string[] = [];
    let caught: unknown;
    try {
      for await (const event of gateway.invokeStream({
        requestId: 'req-drop',
        messages: [{ role: 'user', content: 'stream' }],
      })) {
        if (event.type === 'chunk') {
          received.push(event.delta);
        }
      }
    } catch (err: unknown) {
      caught = err;
    }

    expect(received).toEqual(['part-1']);
    expect(caught).toBeInstanceOf(OpcError);
    expect((caught as OpcError).code).toBe('UNKNOWN_EXTERNAL_EFFECT');
  });

  it('throws OpcError(UNKNOWN_EXTERNAL_EFFECT) if stream closes cleanly without [DONE] or finish_reason', async () => {
    const server = await startLoopbackServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
      res.write('data: {"id":"1","choices":[{"delta":{"content":"truncated"}}]}\n\n');
      res.end();
    });
    activeClose = server.close;

    const gateway = new HttpModelGateway({
      baseUrl: server.baseUrl,
      apiKey: 'sk-trunc',
      defaultModel: 'test-model',
      pricingByModel: {
        'test-model': {
          inputMicroUsdPerMillion: 1_000_000n,
          outputMicroUsdPerMillion: 1_000_000n,
        },
      },
    });

    let caught: unknown;
    try {
      for await (const _event of gateway.invokeStream({
        requestId: 'req-trunc',
        messages: [{ role: 'user', content: 'stream' }],
      })) {
        // consume
      }
    } catch (err: unknown) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(OpcError);
    expect((caught as OpcError).code).toBe('UNKNOWN_EXTERNAL_EFFECT');
  });

  it('aborts cleanly on caller AbortSignal and times out with UNKNOWN_EXTERNAL_EFFECT', async () => {
    const server = await startLoopbackServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
      res.write('data: {"id":"1","choices":[{"delta":{"content":"hello"}}]}\n\n');
      // Intentionally leave stream open until aborted/closed
    });
    activeClose = server.close;

    const gateway = new HttpModelGateway({
      baseUrl: server.baseUrl,
      apiKey: 'sk-abort',
      defaultModel: 'test-model',
      pricingByModel: {
        'test-model': {
          inputMicroUsdPerMillion: 1_000_000n,
          outputMicroUsdPerMillion: 1_000_000n,
        },
      },
      timeoutMs: 5_000,
    });

    const controller = new AbortController();
    const chunks: string[] = [];
    let abortErr: unknown;

    try {
      for await (const event of gateway.invokeStream(
        {
          requestId: 'req-abort',
          messages: [{ role: 'user', content: 'wait' }],
        },
        controller.signal,
      )) {
        if (event.type === 'chunk') {
          chunks.push(event.delta);
          controller.abort();
        }
      }
    } catch (err: unknown) {
      abortErr = err;
    }

    expect(chunks).toEqual(['hello']);
    expect(abortErr).toBeInstanceOf(Error);
    expect((abortErr as Error).name).toBe('AbortError');

    const timedOutGateway = new HttpModelGateway({
      baseUrl: server.baseUrl,
      apiKey: 'sk-timeout',
      defaultModel: 'test-model',
      pricingByModel: {
        'test-model': {
          inputMicroUsdPerMillion: 1_000_000n,
          outputMicroUsdPerMillion: 1_000_000n,
        },
      },
      timeoutMs: 40,
    });

    let timeoutErr: unknown;
    try {
      for await (const _event of timedOutGateway.invokeStream({
        requestId: 'req-timeout',
        messages: [{ role: 'user', content: 'hang' }],
      })) {
        // consume
      }
    } catch (err: unknown) {
      timeoutErr = err;
    }

    expect(timeoutErr).toBeInstanceOf(OpcError);
    expect((timeoutErr as OpcError).code).toBe('UNKNOWN_EXTERNAL_EFFECT');
  });

  it('rejects unconfigured model pricing before making network requests and never leaks apiKey on HTTP error', async () => {
    const secretKey = 'sk-never-expose-me';
    const server = await startLoopbackServer((_req, res) => {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'Invalid auth' } }));
    });
    activeClose = server.close;

    const gateway = new HttpModelGateway({
      baseUrl: server.baseUrl,
      apiKey: secretKey,
      defaultModel: 'known-model',
      pricingByModel: {
        'known-model': {
          inputMicroUsdPerMillion: 1_000_000n,
          outputMicroUsdPerMillion: 1_000_000n,
        },
      },
    });

    let unknownModelErr: unknown;
    try {
      for await (const _event of gateway.invokeStream({
        requestId: 'req-unknown-model',
        model: 'unpriced-model',
        messages: [{ role: 'user', content: 'hi' }],
      })) {
        // consume
      }
    } catch (err: unknown) {
      unknownModelErr = err;
    }

    expect(unknownModelErr).toBeInstanceOf(OpcError);
    expect((unknownModelErr as OpcError).code).toBe('VALIDATION_ERROR');
    expect(server.requests).toHaveLength(0);

    let authErr: unknown;
    try {
      for await (const _event of gateway.invokeStream({
        requestId: 'req-401',
        messages: [{ role: 'user', content: 'hi' }],
      })) {
        // consume
      }
    } catch (err: unknown) {
      authErr = err;
    }

    expect(authErr).toBeInstanceOf(OpcError);
    expect((authErr as OpcError).code).toBe('UNAUTHORIZED');
    expect((authErr as Error).message).not.toContain(secretKey);
    expect(JSON.stringify(authErr)).not.toContain(secretKey);
  });

  it('serializes user contentParts into OpenAI multimodal array while preserving tool message serialization and vision capabilities', async () => {
    const server = await startLoopbackServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
      res.write('data: {"id":"1","choices":[{"delta":{"content":"Described image"}}]}\n\n');
      res.write(
        'data: {"id":"2","choices":[{"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":1500,"completion_tokens":10}}\n\n',
      );
      res.write('data: [DONE]\n\n');
      res.end();
    });
    activeClose = server.close;

    const gateway = new HttpModelGateway({
      baseUrl: server.baseUrl,
      apiKey: 'sk-vision-test',
      providerId: 'magpie',
      defaultModel: 'codex/gpt-6.2-sol',
      pricingByModel: buildPricingMapFromCatalog(MAGPIE_CODEX_MODELS),
      models: MAGPIE_CODEX_MODELS,
    });

    // Vision capability metadata propagated from MAGPIE_CODEX_MODELS
    expect(gateway.describe().supportsVision).toBe(true);
    expect(gateway.describe().maxImageInputTokensEstimate).toBe(1_500);
    expect(gateway.listModels().every((m) => m.supportsVision === true)).toBe(true);
    expect(gateway.listModels().every((m) => m.maxImageInputTokensEstimate === 1_500)).toBe(true);

    const events: ModelStreamEvent[] = [];
    for await (const ev of gateway.invokeStream({
      requestId: 'req-multimodal',
      messages: [
        { role: 'system', content: 'You are a vision analyst.' },
        {
          role: 'user',
          content: 'Describe this chart',
          contentParts: [
            { type: 'text', text: 'Describe this chart' },
            {
              type: 'image_url',
              imageUrl: { url: 'data:image/png;base64,iVBORw0KGgo=', detail: 'high' },
            },
            {
              type: 'image_url',
              imageUrl: { url: 'data:image/jpeg;base64,/9j/4AAQ' },
            },
          ],
        },
        { role: 'tool', name: 'inspect_media', content: '{"width":800,"height":600}' },
      ],
    })) {
      events.push(ev);
    }

    expect(server.requests).toHaveLength(1);
    const body = JSON.parse(server.requests[0]!.bodyText) as {
      readonly messages: readonly Record<string, unknown>[];
    };
    expect(body.messages).toEqual([
      { role: 'system', content: 'You are a vision analyst.' },
      {
        role: 'user',
        content: [
          { type: 'text', text: 'Describe this chart' },
          {
            type: 'image_url',
            image_url: { url: 'data:image/png;base64,iVBORw0KGgo=', detail: 'high' },
          },
          {
            type: 'image_url',
            image_url: { url: 'data:image/jpeg;base64,/9j/4AAQ' },
          },
        ],
      },
      {
        role: 'user',
        content: '[Tool Result: inspect_media]\n{"width":800,"height":600}',
      },
    ]);

    const done = events.find(
      (e): e is Extract<ModelStreamEvent, { type: 'done' }> => e.type === 'done',
    );
    expect(done?.fullText).toBe('Described image');

    // Catalog vision detection via input_modalities and architecture.modality + preset preservation
    const fetchedCatalog = await fetchOpenAiModelsCatalog({
      baseUrl: 'http://127.0.0.1:3425/v1',
      fetchFn: async () =>
        new Response(
          JSON.stringify({
            data: [
              {
                id: 'codex/gpt-6.2-sol',
                pricing: { prompt: '0.000002', completion: '0.00001' },
              },
              {
                id: 'custom/vision-modalities',
                input_modalities: ['text', 'image'],
                pricing: { prompt: '0.000001', completion: '0.000004' },
              },
              {
                id: 'custom/vision-arch',
                architecture: { modality: 'text+image->text' },
                pricing: { prompt: '0.000001', completion: '0.000004' },
              },
              {
                id: 'custom/text-only',
                input_modalities: ['text'],
                pricing: { prompt: '0.000001', completion: '0.000004' },
              },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
    });

    const byId = new Map(fetchedCatalog.map((m) => [m.modelId, m]));
    expect(byId.get('codex/gpt-6.2-sol')?.supportsVision).toBe(true);
    expect(byId.get('codex/gpt-6.2-sol')?.supportsReasoningEffort).toBe(true);
    expect(byId.get('codex/gpt-6.2-sol')?.maxImageInputTokensEstimate).toBe(1_500);
    expect(byId.get('custom/vision-modalities')?.supportsVision).toBe(true);
    expect(byId.get('custom/vision-modalities')?.supportsReasoningEffort).toBeUndefined();
    expect(byId.get('custom/vision-arch')?.supportsVision).toBe(true);
    expect(byId.get('custom/text-only')?.supportsVision).toBeUndefined();
    expect(byId.get('custom/text-only')?.supportsReasoningEffort).toBeUndefined();
  });

  it('defaults supportsReasoningEffort fail-closed to false, honors explicit opt-in, and omits "none" (F-008)', async () => {
    const server = await startLoopbackServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
      res.write('data: {"id":"1","choices":[{"delta":{"content":"ok"}}]}\n\n');
      res.write(
        'data: {"id":"2","choices":[{"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":10,"completion_tokens":5}}\n\n',
      );
      res.write('data: [DONE]\n\n');
      res.end();
    });
    activeClose = server.close;

    const pricingByModel = {
      'ordinary-model': {
        inputMicroUsdPerMillion: 1_000_000n,
        outputMicroUsdPerMillion: 2_000_000n,
      },
    };

    // Default (omitted supportsReasoningEffort) MUST fail closed to false
    const defaultGateway = new HttpModelGateway({
      baseUrl: server.baseUrl,
      defaultModel: 'ordinary-model',
      pricingByModel,
    });
    expect(defaultGateway.describe().supportsReasoningEffort).toBe(false);
    expect(defaultGateway.listModels().every((m) => m.supportsReasoningEffort === false)).toBe(
      true,
    );

    for await (const _ev of defaultGateway.invokeStream({
      requestId: 'req-reason-default-omitted',
      messages: [{ role: 'user', content: 'ordinary model should not receive reasoning_effort' }],
      reasoningEffort: 'high',
    })) {
      // consume
    }
    const payloadDefault = JSON.parse(server.requests[0]!.bodyText) as Record<string, unknown>;
    expect('reasoning_effort' in payloadDefault).toBe(false);

    // Explicit supportsReasoningEffort: true opt-in forwards trimmed reasoning_effort, still omitting "none"
    const enabledGateway = new HttpModelGateway({
      baseUrl: server.baseUrl,
      defaultModel: 'ordinary-model',
      pricingByModel,
      supportsReasoningEffort: true,
    });
    expect(enabledGateway.describe().supportsReasoningEffort).toBe(true);
    expect(enabledGateway.listModels().every((m) => m.supportsReasoningEffort === true)).toBe(true);

    for await (const _ev of enabledGateway.invokeStream({
      requestId: 'req-reason-high',
      messages: [{ role: 'user', content: 'solve deeply' }],
      reasoningEffort: '  high  ',
    })) {
      // consume
    }
    const payloadHigh = JSON.parse(server.requests[1]!.bodyText) as Record<string, unknown>;
    expect(payloadHigh['reasoning_effort']).toBe('high');

    for await (const _ev of enabledGateway.invokeStream({
      requestId: 'req-reason-none',
      messages: [{ role: 'user', content: 'skip reasoning' }],
      reasoningEffort: 'none',
    })) {
      // consume
    }
    const payloadNone = JSON.parse(server.requests[2]!.bodyText) as Record<string, unknown>;
    expect('reasoning_effort' in payloadNone).toBe(false);

    for await (const _ev of enabledGateway.invokeStream({
      requestId: 'req-reason-none-case',
      messages: [{ role: 'user', content: 'skip reasoning upper' }],
      reasoningEffort: ' NONE ',
    })) {
      // consume
    }
    const payloadNoneUpper = JSON.parse(server.requests[3]!.bodyText) as Record<string, unknown>;
    expect('reasoning_effort' in payloadNoneUpper).toBe(false);

    // Explicit supportsReasoningEffort: false omits reasoning_effort
    const disabledGateway = new HttpModelGateway({
      baseUrl: server.baseUrl,
      defaultModel: 'ordinary-model',
      pricingByModel,
      supportsReasoningEffort: false,
    });
    expect(disabledGateway.describe().supportsReasoningEffort).toBe(false);
    expect(disabledGateway.listModels().every((m) => m.supportsReasoningEffort === false)).toBe(
      true,
    );

    for await (const _ev of disabledGateway.invokeStream({
      requestId: 'req-reason-disabled',
      messages: [{ role: 'user', content: 'unsupported adapter' }],
      reasoningEffort: 'high',
    })) {
      // consume
    }
    const payloadDisabled = JSON.parse(server.requests[4]!.bodyText) as Record<string, unknown>;
    expect('reasoning_effort' in payloadDisabled).toBe(false);
  });

  it('enforces per-model supportsReasoningEffort in mixed catalogs directly and via OPC_MODEL_CATALOG_JSON (F-008)', async () => {
    const server = await startLoopbackServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
      res.write('data: {"id":"1","choices":[{"delta":{"content":"ok"}}]}\n\n');
      res.write(
        'data: {"id":"2","choices":[{"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":10,"completion_tokens":5}}\n\n',
      );
      res.write('data: [DONE]\n\n');
      res.end();
    });
    activeClose = server.close;

    const mixedModels: readonly ModelCatalogEntry[] = [
      {
        modelId: 'reasoning-pro',
        displayName: 'Reasoning Pro',
        providerId: 'mixed-gw',
        pricing: {
          inputMicroUsdPerMillion: 2_000_000n,
          outputMicroUsdPerMillion: 10_000_000n,
        },
        maxContextTokens: 200_000,
        maxOutputTokens: 32_768,
        supportsStreaming: true,
        supportsToolCalls: true,
        supportsJsonMode: true,
        supportsReasoningEffort: true,
        supportedTiers: ['T3', 'T4'],
        qualityScore: 95,
        expectedLatencyMs: 900,
        expectedModelCostMicroUsd: nonNegativeMicroUsd(40_000n),
      },
      {
        modelId: 'ordinary-chat',
        displayName: 'Ordinary Chat',
        providerId: 'mixed-gw',
        pricing: {
          inputMicroUsdPerMillion: 500_000n,
          outputMicroUsdPerMillion: 1_500_000n,
        },
        maxContextTokens: 128_000,
        maxOutputTokens: 16_384,
        supportsStreaming: true,
        supportsToolCalls: true,
        supportsJsonMode: true,
        // supportsReasoningEffort intentionally omitted -> must default fail-closed to false
        supportedTiers: ['T1', 'T2'],
        qualityScore: 84,
        expectedLatencyMs: 400,
        expectedModelCostMicroUsd: nonNegativeMicroUsd(8_000n),
      },
    ];

    const directGateway = new HttpModelGateway({
      baseUrl: server.baseUrl,
      providerId: 'mixed-gw',
      defaultModel: 'ordinary-chat',
      pricingByModel: buildPricingMapFromCatalog(mixedModels),
      models: mixedModels,
    });

    expect(directGateway.describe().modelId).toBe('ordinary-chat');
    expect(directGateway.describe().supportsReasoningEffort).toBe(false);
    const directCapsById = new Map(directGateway.listModels().map((m) => [m.modelId, m]));
    expect(directCapsById.get('reasoning-pro')?.supportsReasoningEffort).toBe(true);
    expect(directCapsById.get('ordinary-chat')?.supportsReasoningEffort).toBe(false);

    for await (const _ev of directGateway.invokeStream({
      requestId: 'req-direct-reasoning',
      model: 'reasoning-pro',
      messages: [{ role: 'user', content: 'prove theorem' }],
      reasoningEffort: 'high',
    })) {
      // consume
    }
    const directReasoningBody = JSON.parse(server.requests[0]!.bodyText) as Record<string, unknown>;
    expect(directReasoningBody['model']).toBe('reasoning-pro');
    expect(directReasoningBody['reasoning_effort']).toBe('high');

    for await (const _ev of directGateway.invokeStream({
      requestId: 'req-direct-ordinary',
      model: 'ordinary-chat',
      messages: [{ role: 'user', content: 'quick summary' }],
      reasoningEffort: 'high',
    })) {
      // consume
    }
    const directOrdinaryBody = JSON.parse(server.requests[1]!.bodyText) as Record<string, unknown>;
    expect(directOrdinaryBody['model']).toBe('ordinary-chat');
    expect('reasoning_effort' in directOrdinaryBody).toBe(false);

    // End-to-end OPC_MODEL_CATALOG_JSON wiring via createProductionServerDepsFromEnv
    const dummyPool = {} as NonNullable<ProductionServerEnvOverrides['pool']>;
    const deps = createProductionServerDepsFromEnv(
      {
        OPC_DISABLE_DOCKER: '1',
        OPC_MODEL_BASE_URL: server.baseUrl,
        OPC_MODEL_DEFAULT: 'ordinary-env-model',
        OPC_MODEL_CATALOG_JSON: JSON.stringify([
          {
            modelId: 'reasoning-env-model',
            displayName: 'Reasoning Env',
            inputMicroUsdPerMillion: '2000000',
            outputMicroUsdPerMillion: '10000000',
            supportsReasoningEffort: true,
            supportedTiers: ['T3', 'T4'],
          },
          {
            modelId: 'ordinary-env-model',
            displayName: 'Ordinary Env',
            inputMicroUsdPerMillion: '500000',
            outputMicroUsdPerMillion: '1500000',
            supportedTiers: ['T1', 'T2'],
          },
        ]),
      },
      { pool: dummyPool, autoStartWorkers: false },
    );

    expect(deps.modelGateway).toBeDefined();
    const envGateway = deps.modelGateway!;
    expect(envGateway.describe().modelId).toBe('ordinary-env-model');
    expect(envGateway.describe().supportsReasoningEffort).toBe(false);
    const envCapsById = new Map(envGateway.listModels!().map((m) => [m.modelId, m]));
    expect(envCapsById.get('reasoning-env-model')?.supportsReasoningEffort).toBe(true);
    expect(envCapsById.get('ordinary-env-model')?.supportsReasoningEffort).toBe(false);

    for await (const _ev of envGateway.invokeStream({
      requestId: 'req-env-reasoning',
      model: 'reasoning-env-model',
      messages: [{ role: 'user', content: 'deep plan' }],
      reasoningEffort: 'high',
    })) {
      // consume
    }
    const envReasoningBody = JSON.parse(server.requests[2]!.bodyText) as Record<string, unknown>;
    expect(envReasoningBody['model']).toBe('reasoning-env-model');
    expect(envReasoningBody['reasoning_effort']).toBe('high');

    for await (const _ev of envGateway.invokeStream({
      requestId: 'req-env-ordinary',
      model: 'ordinary-env-model',
      messages: [{ role: 'user', content: 'standard chat' }],
      reasoningEffort: 'high',
    })) {
      // consume
    }
    const envOrdinaryBody = JSON.parse(server.requests[3]!.bodyText) as Record<string, unknown>;
    expect(envOrdinaryBody['model']).toBe('ordinary-env-model');
    expect('reasoning_effort' in envOrdinaryBody).toBe(false);

    // Invalid non-boolean supportsReasoningEffort in OPC_MODEL_CATALOG_JSON fails closed
    expect(() =>
      createProductionServerDepsFromEnv(
        {
          OPC_DISABLE_DOCKER: '1',
          OPC_MODEL_BASE_URL: server.baseUrl,
          OPC_MODEL_CATALOG_JSON: JSON.stringify([
            {
              modelId: 'bad-flag-model',
              supportsReasoningEffort: 'true',
            },
          ]),
        },
        { pool: dummyPool, autoStartWorkers: false },
      ),
    ).toThrow(/supportsReasoningEffort/);
  });

  it('passes redirect: "error", blocks HTTP 307 redirects without leaking Authorization, and rejects oversized Content-Length and chunked SSE streams (PR1-P1-03)', async () => {
    const seenRedirects: Array<NonNullable<Parameters<typeof fetch>[1]>['redirect']> = [];
    const encoder = new TextEncoder();

    // 1. Verify redirect: "error" is forwarded to fetchFn
    const spyGateway = new HttpModelGateway({
      baseUrl: 'https://models.example.test/v1',
      apiKey: 'sk-spy-secret',
      defaultModel: 'test-model',
      pricingByModel: {
        'test-model': {
          inputMicroUsdPerMillion: 1_000_000n,
          outputMicroUsdPerMillion: 1_000_000n,
        },
      },
      fetchFn: async (_input, init) => {
        seenRedirects.push(init?.redirect);
        const sse =
          'data: {"id":"1","choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n';
        return new Response(sse, {
          status: 200,
          headers: { 'Content-Type': 'text/event-stream' },
        });
      },
    });
    for await (const _ev of spyGateway.invokeStream({
      requestId: 'req-redirect-flag',
      messages: [{ role: 'user', content: 'hi' }],
    })) {
      // consume
    }
    expect(seenRedirects).toEqual(['error']);

    // 2. Real loopback 307 redirect MUST fail closed without forwarding request or Authorization to target
    const targetServer = await startLoopbackServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.end('data: [DONE]\n\n');
    });
    const redirectServer = await startLoopbackServer((_req, res) => {
      res.writeHead(307, { Location: `${targetServer.baseUrl}/chat/completions` });
      res.end();
    });
    try {
      const redirectGateway = new HttpModelGateway({
        baseUrl: redirectServer.baseUrl,
        apiKey: 'sk-must-not-leak-redirect',
        defaultModel: 'test-model',
        pricingByModel: {
          'test-model': {
            inputMicroUsdPerMillion: 1_000_000n,
            outputMicroUsdPerMillion: 1_000_000n,
          },
        },
      });
      let redirectErr: unknown;
      try {
        for await (const _ev of redirectGateway.invokeStream({
          requestId: 'req-307',
          messages: [{ role: 'user', content: 'hello' }],
        })) {
          // consume
        }
      } catch (err: unknown) {
        redirectErr = err;
      }
      expect(redirectErr).toBeInstanceOf(OpcError);
      expect((redirectErr as OpcError).code).toBe('UNKNOWN_EXTERNAL_EFFECT');
      expect(targetServer.requests).toHaveLength(0);
    } finally {
      await redirectServer.close();
      await targetServer.close();
    }

    // 3. Reject oversized Content-Length before reading SSE stream
    let clPulled = false;
    let clCancelled = false;
    const clGateway = new HttpModelGateway({
      baseUrl: 'https://models.example.test/v1',
      defaultModel: 'test-model',
      maxResponseBytes: 256,
      pricingByModel: {
        'test-model': {
          inputMicroUsdPerMillion: 1_000_000n,
          outputMicroUsdPerMillion: 1_000_000n,
        },
      },
      fetchFn: async () =>
        new Response(
          new ReadableStream(
            {
              pull() {
                clPulled = true;
              },
              cancel() {
                clCancelled = true;
              },
            },
            { highWaterMark: 0 },
          ),
          {
            status: 200,
            headers: {
              'Content-Type': 'text/event-stream',
              'Content-Length': '65536',
            },
          },
        ),
    });
    let clErr: unknown;
    try {
      for await (const _ev of clGateway.invokeStream({
        requestId: 'req-cl-cap',
        messages: [{ role: 'user', content: 'hi' }],
      })) {
        // consume
      }
    } catch (err: unknown) {
      clErr = err;
    }
    expect(clErr).toBeInstanceOf(OpcError);
    expect((clErr as OpcError).code).toBe('UNKNOWN_EXTERNAL_EFFECT');
    expect((clErr as OpcError).message).toMatch(/maximum size limit/i);
    expect(clPulled).toBe(false);
    expect(clCancelled).toBe(true);

    // 4. Reject oversized chunked SSE stream without Content-Length mid-stream
    let sseChunks = 0;
    let sseCancelled = false;
    const chunkedGateway = new HttpModelGateway({
      baseUrl: 'https://models.example.test/v1',
      defaultModel: 'test-model',
      maxResponseBytes: 256,
      pricingByModel: {
        'test-model': {
          inputMicroUsdPerMillion: 1_000_000n,
          outputMicroUsdPerMillion: 1_000_000n,
        },
      },
      fetchFn: async () =>
        new Response(
          new ReadableStream(
            {
              pull(controller) {
                sseChunks += 1;
                controller.enqueue(
                  encoder.encode(
                    `data: ${JSON.stringify({ choices: [{ delta: { content: 'a'.repeat(180) } }] })}\n\n`,
                  ),
                );
              },
              cancel() {
                sseCancelled = true;
              },
            },
            { highWaterMark: 0 },
          ),
          {
            status: 200,
            headers: { 'Content-Type': 'text/event-stream' },
          },
        ),
    });
    let streamErr: unknown;
    try {
      for await (const _ev of chunkedGateway.invokeStream({
        requestId: 'req-sse-cap',
        messages: [{ role: 'user', content: 'hi' }],
      })) {
        // consume
      }
    } catch (err: unknown) {
      streamErr = err;
    }
    expect(streamErr).toBeInstanceOf(OpcError);
    expect((streamErr as OpcError).code).toBe('UNKNOWN_EXTERNAL_EFFECT');
    expect((streamErr as OpcError).message).toMatch(/maximum size limit/i);
    expect(sseChunks).toBeLessThanOrEqual(2);
    expect(sseCancelled).toBe(true);
  });
});
