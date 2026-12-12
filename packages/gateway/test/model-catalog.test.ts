import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { describe, expect, it } from 'vitest';
import { OpcError } from '@opc/shared';
import {
  HttpModelGateway,
  MAGPIE_CODEX_MODELS,
  buildPricingMapFromCatalog,
  fetchOpenAiModelsCatalog,
  parseOpenAiModelsCatalog,
  parseUsdPerTokenToMicroUsdPerMillion,
  resolveModelCatalogPreset,
} from '../src/index.js';

describe('model-catalog & multi-model HttpModelGateway', () => {
  it('converts USD-per-token decimals to exact BigInt micro-USD per 1M tokens without floating-point drift', () => {
    expect(parseUsdPerTokenToMicroUsdPerMillion('0')).toBe(0n);
    expect(parseUsdPerTokenToMicroUsdPerMillion('0.0000001')).toBe(100_000n);
    expect(parseUsdPerTokenToMicroUsdPerMillion('0.0000005')).toBe(500_000n);
    expect(parseUsdPerTokenToMicroUsdPerMillion('0.000002')).toBe(2_000_000n);
    expect(parseUsdPerTokenToMicroUsdPerMillion('0.00001')).toBe(10_000_000n);
    expect(parseUsdPerTokenToMicroUsdPerMillion('0.00005')).toBe(50_000_000n);
    expect(parseUsdPerTokenToMicroUsdPerMillion('0.00000059758')).toBe(597_580n);
    expect(parseUsdPerTokenToMicroUsdPerMillion('1e-7')).toBe(100_000n);
    expect(parseUsdPerTokenToMicroUsdPerMillion('2.5e-6')).toBe(2_500_000n);
    // Conservative ceiling on sub-micro-USD fractional tail
    expect(parseUsdPerTokenToMicroUsdPerMillion('0.0000000000001')).toBe(1n);
    expect(parseUsdPerTokenToMicroUsdPerMillion('0.0000000000011')).toBe(2n);

    expect(() => parseUsdPerTokenToMicroUsdPerMillion('-0.000001')).toThrow();
    expect(() => parseUsdPerTokenToMicroUsdPerMillion('not-a-number')).toThrow();
  });

  it('exposes all 10 Magpie Codex models via magpie-codex preset covering T1-T5', () => {
    const preset = resolveModelCatalogPreset('magpie-codex');
    expect(preset).toHaveLength(10);
    expect(preset.map((m) => m.modelId)).toEqual([
      'codex/gpt-6-luna',
      'codex/gpt-5.6-luna',
      'codex/gpt-6.1-terra',
      'codex/gpt-6.2-sol',
      'codex/gpt-6.1-sol',
      'codex/gpt-6-sol',
      'codex/gpt-5.6-terra',
      'codex/gpt-5.6-sol',
      'codex/gpt-6.2-astra',
      'codex/gpt-6-astra',
    ]);

    const coveredTiers = new Set(preset.flatMap((m) => m.supportedTiers));
    expect([...coveredTiers].sort()).toEqual(['T1', 'T2', 'T3', 'T4', 'T5']);

    const pricingMap = buildPricingMapFromCatalog(preset);
    expect(pricingMap['codex/gpt-6-luna']).toEqual({
      inputMicroUsdPerMillion: 100_000n,
      outputMicroUsdPerMillion: 500_000n,
    });
    expect(pricingMap['codex/gpt-6.2-astra']).toEqual({
      inputMicroUsdPerMillion: 8_000_000n,
      outputMicroUsdPerMillion: 40_000_000n,
    });
    expect(() => resolveModelCatalogPreset('nonexistent')).toThrow();
  });

  it('filters and parses live OpenAI/Magpie /v1/models payload with prefixFilters', async () => {
    const mockPayload = {
      object: 'list',
      data: [
        {
          id: 'auto/claude-sonnet-5-5',
          display_name: 'Claude Sonnet 5.5',
          owned_by: 'codekey',
          context_length: 1_000_000,
          max_output_tokens: 128_000,
          pricing: { prompt: '0.000002', completion: '0.00001' },
        },
        {
          id: 'codex/gpt-6.2-sol',
          display_name: 'GPT-6.2-Sol',
          owned_by: 'codex',
          context_length: 500_000,
          max_output_tokens: 128_000,
          tool_call: true,
          pricing: { prompt: '0.000002', completion: '0.00001' },
        },
        {
          id: 'codex/gpt-6.3-experimental',
          display_name: 'GPT-6.3 Experimental',
          owned_by: 'codex',
          context_length: 600_000,
          max_output_tokens: 128_000,
          tool_call: true,
          pricing: { prompt: '0.000003', completion: '0.000015' },
        },
      ],
    };

    const parsed = parseOpenAiModelsCatalog(mockPayload, {
      prefixFilters: ['codex/'],
      providerId: 'magpie',
    });
    expect(parsed).toHaveLength(2);
    expect(parsed[0]).toMatchObject({
      modelId: 'codex/gpt-6.2-sol',
      providerId: 'magpie',
      maxContextTokens: 500_000,
      supportedTiers: ['T2', 'T3'],
      qualityScore: 93,
      pricing: {
        inputMicroUsdPerMillion: 2_000_000n,
        outputMicroUsdPerMillion: 10_000_000n,
      },
    });
    expect(parsed[1]).toMatchObject({
      modelId: 'codex/gpt-6.3-experimental',
      providerId: 'magpie',
      maxContextTokens: 600_000,
      supportedTiers: ['T2', 'T3'],
      pricing: {
        inputMicroUsdPerMillion: 3_000_000n,
        outputMicroUsdPerMillion: 15_000_000n,
      },
    });

    let requestedUrl = '';
    let authHeader = '';
    const fetched = await fetchOpenAiModelsCatalog({
      baseUrl: 'http://127.0.0.1:3425/v1/',
      apiKey: 'magpie',
      prefixFilters: ['codex/'],
      providerId: 'magpie',
      fetchFn: async (input, init) => {
        requestedUrl = String(input);
        authHeader = (init?.headers as Record<string, string>)['Authorization'] ?? '';
        return new Response(JSON.stringify(mockPayload), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      },
    });
    expect(requestedUrl).toBe('http://127.0.0.1:3425/v1/models');
    expect(authHeader).toBe('Bearer magpie');
    expect(fetched.map((m) => m.modelId)).toEqual([
      'codex/gpt-6.2-sol',
      'codex/gpt-6.3-experimental',
    ]);
  });

  it('registers all 10 Codex models in HttpModelGateway and meters per-model costs accurately', async () => {
    const encoder = new TextEncoder();
    const seenModels: string[] = [];

    const gateway = new HttpModelGateway({
      baseUrl: 'http://127.0.0.1:3425/v1',
      apiKey: 'magpie',
      providerId: 'magpie',
      defaultModel: 'codex/gpt-6.2-sol',
      pricingByModel: buildPricingMapFromCatalog(MAGPIE_CODEX_MODELS),
      models: MAGPIE_CODEX_MODELS,
      fetchFn: async (_input, init) => {
        const body = JSON.parse(String(init?.body ?? '{}')) as { model: string };
        seenModels.push(body.model);
        const sse = [
          `data: ${JSON.stringify({ choices: [{ delta: { content: '{"ok":true}' } }] })}\n\n`,
          `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 1_000, completion_tokens: 500 } })}\n\n`,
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

    expect(gateway.describe().modelId).toBe('codex/gpt-6.2-sol');
    expect(gateway.describe().providerId).toBe('magpie');
    expect(gateway.describe().maxContextTokens).toBe(500_000);
    expect(gateway.listModels()).toHaveLength(10);
    expect(gateway.getCatalog()).toHaveLength(10);

    // Invoke cheap T1 model (codex/gpt-6-luna: $0.10/1M in, $0.50/1M out)
    let lunaCost = 0n;
    for await (const ev of gateway.invokeStream({
      requestId: 'req-luna',
      model: 'codex/gpt-6-luna',
      messages: [{ role: 'user', content: 'hi' }],
    })) {
      if (ev.type === 'done') {
        lunaCost = ev.usage.costMicroUsd;
      }
    }
    // 1000 * 100_000 / 1_000_000 = 100n; 500 * 500_000 / 1_000_000 = 250n => 350n
    expect(lunaCost).toBe(350n);

    // Invoke flagship T5 model (codex/gpt-6.2-astra: $8/1M in, $40/1M out)
    let astraCost = 0n;
    for await (const ev of gateway.invokeStream({
      requestId: 'req-astra',
      model: 'codex/gpt-6.2-astra',
      messages: [{ role: 'user', content: 'reason deeply' }],
    })) {
      if (ev.type === 'done') {
        astraCost = ev.usage.costMicroUsd;
      }
    }
    // 1000 * 8_000_000 / 1_000_000 = 8_000n; 500 * 40_000_000 / 1_000_000 = 20_000n => 28_000n
    expect(astraCost).toBe(28_000n);
    expect(seenModels).toEqual(['codex/gpt-6-luna', 'codex/gpt-6.2-astra']);
  });

  it('passes redirect: "error", blocks HTTP 307 redirects, and rejects oversized Content-Length and chunked catalog streams (PR1-P1-03)', async () => {
    const seenRedirects: Array<NonNullable<Parameters<typeof fetch>[1]>['redirect']> = [];

    // 1. Verify redirect: "error" is passed to fetchFn
    await fetchOpenAiModelsCatalog({
      baseUrl: 'http://127.0.0.1:3425/v1',
      fetchFn: async (_input, init) => {
        seenRedirects.push(init?.redirect);
        return new Response(JSON.stringify({ data: [] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      },
    });
    expect(seenRedirects).toEqual(['error']);

    // 2. Real loopback 307 redirect MUST fail closed without hitting target
    let targetHits = 0;
    const targetServer = createServer((_req, res) => {
      targetHits += 1;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ data: [] }));
    });
    await new Promise<void>((resolveReady) => targetServer.listen(0, '127.0.0.1', () => resolveReady()));
    const targetAddr = targetServer.address() as AddressInfo;

    const redirectServer = createServer((_req, res) => {
      res.writeHead(307, {
        Location: `http://127.0.0.1:${targetAddr.port}/v1/models`,
      });
      res.end();
    });
    await new Promise<void>((resolveReady) => redirectServer.listen(0, '127.0.0.1', () => resolveReady()));
    const redirectAddr = redirectServer.address() as AddressInfo;

    try {
      await expect(
        fetchOpenAiModelsCatalog({
          baseUrl: `http://127.0.0.1:${redirectAddr.port}/v1`,
          apiKey: 'sk-catalog-secret',
        }),
      ).rejects.toMatchObject({
        name: 'OpcError',
        code: 'UNKNOWN_EXTERNAL_EFFECT',
      });
      expect(targetHits).toBe(0);
    } finally {
      redirectServer.closeAllConnections?.();
      targetServer.closeAllConnections?.();
      await new Promise<void>((r) => redirectServer.close(() => r()));
      await new Promise<void>((r) => targetServer.close(() => r()));
    }

    // 3. Reject oversized Content-Length before reading stream
    let clPulled = false;
    let clCancelled = false;
    await expect(
      fetchOpenAiModelsCatalog({
        baseUrl: 'https://models.example.test/v1',
        maxResponseBytes: 256,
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
                'Content-Type': 'application/json',
                'Content-Length': '1048576',
              },
            },
          ),
      }),
    ).rejects.toMatchObject({
      name: 'OpcError',
      code: 'UNKNOWN_EXTERNAL_EFFECT',
      message: expect.stringMatching(/maximum size limit/i),
    });
    expect(clPulled).toBe(false);
    expect(clCancelled).toBe(true);

    // 4. Reject oversized chunked catalog stream without Content-Length mid-stream
    let chunksPulled = 0;
    let streamCancelled = false;
    const encoder = new TextEncoder();
    await expect(
      fetchOpenAiModelsCatalog({
        baseUrl: 'https://models.example.test/v1',
        maxResponseBytes: 256,
        fetchFn: async () =>
          new Response(
            new ReadableStream(
              {
                pull(controller) {
                  chunksPulled += 1;
                  controller.enqueue(encoder.encode('{"data":[' + '"x",'.repeat(60)));
                },
                cancel() {
                  streamCancelled = true;
                },
              },
              { highWaterMark: 0 },
            ),
            {
              status: 200,
              headers: { 'Content-Type': 'application/json' },
            },
          ),
      }),
    ).rejects.toMatchObject({
      name: 'OpcError',
      code: 'UNKNOWN_EXTERNAL_EFFECT',
      message: expect.stringMatching(/maximum size limit/i),
    });
    expect(chunksPulled).toBeLessThanOrEqual(2);
    expect(streamCancelled).toBe(true);
  });
});
