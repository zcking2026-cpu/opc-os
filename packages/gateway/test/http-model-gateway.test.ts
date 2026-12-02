import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { OpcError, nonNegativeMicroUsd } from '@opc/shared';
import {
  HttpModelGateway,
  MAGPIE_CODEX_MODELS,
  buildPricingMapFromCatalog,
  fetchOpenAiModelsCatalog,
  type ModelGatewayPort,
  type ModelStreamEvent,
} from '../src/index.js';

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
    expect(byId.get('codex/gpt-6.2-sol')?.maxImageInputTokensEstimate).toBe(1_500);
    expect(byId.get('custom/vision-modalities')?.supportsVision).toBe(true);
    expect(byId.get('custom/vision-arch')?.supportsVision).toBe(true);
    expect(byId.get('custom/text-only')?.supportsVision).toBeUndefined();
  });
});
