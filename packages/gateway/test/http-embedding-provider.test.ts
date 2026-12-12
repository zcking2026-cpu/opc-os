import { describe, expect, it, vi } from 'vitest';
import { OpcError } from '@opc/shared';
import {
  DEFAULT_DETERMINISTIC_INDEX_VERSION,
  DEFAULT_HTTP_EMBEDDING_MAX_RESPONSE_BYTES,
  DEFAULT_HTTP_EMBEDDING_MAX_VECTOR_LENGTH,
  DEFAULT_HTTP_EMBEDDING_PROVIDER_ID,
  DeterministicEmbeddingProvider,
  EMBEDDING_DIMENSIONS,
  HttpEmbeddingProvider,
  formatPgVectorLiteral,
  type EmbeddingProjectionMode,
  type EmbeddingProviderPort,
  type FetchLike,
} from '../src/index.js';
import {
  createOpcServer,
  createProductionServerDepsFromEnv,
  getOpcServerBackgroundRuntime,
  type ProductionServerEnvOverrides,
} from '../../../apps/server/src/index.js';

function l2Norm(vector: readonly number[]): number {
  let sumSq = 0;
  for (const v of vector) {
    sumSq += v * v;
  }
  return Math.sqrt(sumSq);
}

function makeVector(length: number, fillFn: (index: number) => number): number[] {
  return Array.from({ length }, (_, i) => fillFn(i));
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

describe('HttpEmbeddingProvider', () => {
  it('exposes EmbeddingProviderPort descriptor with defaults and custom overrides', () => {
    const defaultProvider = new HttpEmbeddingProvider({
      baseUrl: 'https://api.example.com/v1',
      model: 'text-embedding-3-small',
    });
    const port: EmbeddingProviderPort = defaultProvider;
    expect(port.describe()).toEqual({
      providerId: DEFAULT_HTTP_EMBEDDING_PROVIDER_ID,
      indexVersion: 'http:text-embedding-3-small:64d:strict',
      dimensions: EMBEDDING_DIMENSIONS,
      transport: 'external',
    });

    const customProvider = new HttpEmbeddingProvider({
      baseUrl: 'https://api.example.com/v1/embeddings',
      model: '  bge-large-zh  ',
      providerId: '  custom-embedder  ',
      projectionMode: 'folded_l2',
      timeoutMs: 30_000,
    });
    expect(customProvider.describe()).toEqual({
      providerId: 'custom-embedder',
      indexVersion: 'http:bge-large-zh:64d:folded_l2',
      dimensions: 64,
      transport: 'external',
    });

    const explicitVersion = new HttpEmbeddingProvider({
      baseUrl: 'https://api.example.com/v1',
      model: 'text-embedding-3-large',
      indexVersion: 'custom-v9-64d',
      projectionMode: 'truncate_l2',
    });
    expect(explicitVersion.describe()).toEqual({
      providerId: 'http-openai-embedding',
      indexVersion: 'custom-v9-64d',
      dimensions: 64,
      transport: 'external',
    });
  });

  it('sends OpenAI-compatible POST /embeddings request, normalizes URLs, includes optional auth header, and L2-normalizes 64-dim vector', async () => {
    const calls: Array<{ readonly url: string; readonly init: RequestInit | undefined }> = [];
    const raw64 = makeVector(64, (i) => (i % 2 === 0 ? (i + 1) * 0.5 : -(i + 1) * 0.25));

    const fetchFn: FetchLike = async (input, init) => {
      calls.push({ url: String(input), init });
      return jsonResponse({
        object: 'list',
        data: [{ object: 'embedding', index: 0, embedding: raw64 }],
      });
    };

    const provider = new HttpEmbeddingProvider({
      baseUrl: '  https://api.example.com/v1///  ',
      model: 'text-embedding-3-small',
      apiKey: '  sk-embed-secret-123  ',
      fetchFn,
    });

    const vec = await provider.embed('  hello bilingual 记忆  ');
    expect(Object.isFrozen(vec)).toBe(true);
    expect(vec).toHaveLength(64);
    expect(l2Norm(vec)).toBeCloseTo(1, 10);
    expect(formatPgVectorLiteral(vec)).toMatch(/^\[.*\]$/);

    const expectedNorm = l2Norm(raw64);
    for (let i = 0; i < 64; i += 1) {
      expect(vec[i]).toBeCloseTo(raw64[i]! / expectedNorm, 12);
    }

    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe('https://api.example.com/v1/embeddings');
    expect(calls[0]!.init?.method).toBe('POST');
    const headers = calls[0]!.init?.headers as Record<string, string>;
    expect(headers['Content-Type']).toBe('application/json');
    expect(headers['Authorization']).toBe('Bearer sk-embed-secret-123');
    expect(JSON.parse(String(calls[0]!.init?.body))).toEqual({
      model: 'text-embedding-3-small',
      input: 'hello bilingual 记忆',
      dimensions: 64,
    });

    // URL already ending in /embeddings (with and without trailing slash) and without apiKey
    const urlVariants: ReadonlyArray<readonly [string, string]> = [
      ['https://api.example.com/v1/embeddings', 'https://api.example.com/v1/embeddings'],
      ['https://api.example.com/v1/embeddings/', 'https://api.example.com/v1/embeddings'],
      ['http://127.0.0.1:8080', 'http://127.0.0.1:8080/embeddings'],
      ['http://127.0.0.1:8080/', 'http://127.0.0.1:8080/embeddings'],
      [
        'https://azure.example.com/openai/deployments/e1/embeddings?api-version=2024-02-01',
        'https://azure.example.com/openai/deployments/e1/embeddings?api-version=2024-02-01',
      ],
    ];

    for (const [inputBaseUrl, expectedUrl] of urlVariants) {
      let seenUrl = '';
      let seenHeaders: Record<string, string> = {};
      const p = new HttpEmbeddingProvider({
        baseUrl: inputBaseUrl,
        model: 'embed-model',
        fetchFn: async (u, init) => {
          seenUrl = String(u);
          seenHeaders = (init?.headers as Record<string, string>) ?? {};
          return jsonResponse({ data: [{ embedding: raw64 }] });
        },
      });
      await p.embed('test url normalization');
      expect(seenUrl).toBe(expectedUrl);
      expect(seenHeaders['Authorization']).toBeUndefined();
    }
  });

  it('enforces projectionMode: strict rejects >64 and <64 dims; truncate_l2 and folded_l2 deterministically project 1536-dim vectors to unit-norm 64-dim', async () => {
    const raw1536 = makeVector(1536, (i) => Math.sin(i * 0.37) + ((i % 7) - 3) * 0.1);
    const raw32 = makeVector(32, (i) => i + 1);

    const strictProvider = new HttpEmbeddingProvider({
      baseUrl: 'https://api.example.com/v1',
      model: 'text-embedding-3-small',
      fetchFn: async () => jsonResponse({ data: [{ embedding: raw1536 }] }),
    });

    await expect(strictProvider.embed('strict over-dim')).rejects.toMatchObject({
      name: 'OpcError',
      code: 'VALIDATION_ERROR',
      message: expect.stringMatching(/1536.*64.*truncate_l2.*folded_l2/),
    });

    // <64 dims is always rejected regardless of projectionMode
    for (const mode of ['strict', 'truncate_l2', 'folded_l2'] as readonly EmbeddingProjectionMode[]) {
      const underDimProvider = new HttpEmbeddingProvider({
        baseUrl: 'https://api.example.com/v1',
        model: 'short-model',
        projectionMode: mode,
        fetchFn: async () => jsonResponse({ data: [{ embedding: raw32 }] }),
      });
      await expect(underDimProvider.embed('under-dim')).rejects.toMatchObject({
        name: 'OpcError',
        code: 'VALIDATION_ERROR',
      });
    }

    // truncate_l2 takes first 64 elements and L2-normalizes
    const truncateProvider = new HttpEmbeddingProvider({
      baseUrl: 'https://api.example.com/v1',
      model: 'text-embedding-3-small',
      projectionMode: 'truncate_l2',
      fetchFn: async () => jsonResponse({ data: [{ embedding: raw1536 }] }),
    });

    const trunc1 = await truncateProvider.embed('hello');
    const trunc2 = await truncateProvider.embed('hello');
    expect(trunc1).toEqual(trunc2);
    expect(Object.isFrozen(trunc1)).toBe(true);
    expect(trunc1).toHaveLength(64);
    expect(l2Norm(trunc1)).toBeCloseTo(1, 10);

    const expectedTruncSlice = raw1536.slice(0, 64);
    const expectedTruncNorm = l2Norm(expectedTruncSlice);
    for (let i = 0; i < 64; i += 1) {
      expect(trunc1[i]).toBeCloseTo(expectedTruncSlice[i]! / expectedTruncNorm, 12);
    }

    // folded_l2 folds all 1536 elements with alternating block signs into 64 bins and L2-normalizes
    const foldedProvider = new HttpEmbeddingProvider({
      baseUrl: 'https://api.example.com/v1',
      model: 'text-embedding-3-small',
      projectionMode: 'folded_l2',
      fetchFn: async () => jsonResponse({ data: [{ embedding: raw1536 }] }),
    });

    const fold1 = await foldedProvider.embed('hello');
    const fold2 = await foldedProvider.embed('hello');
    expect(fold1).toEqual(fold2);
    expect(Object.isFrozen(fold1)).toBe(true);
    expect(fold1).toHaveLength(64);
    expect(l2Norm(fold1)).toBeCloseTo(1, 10);
    expect(fold1).not.toEqual(trunc1);

    const manualFold = new Array<number>(64).fill(0);
    for (let i = 0; i < raw1536.length; i += 1) {
      const sign = (Math.floor(i / 64) & 1) === 0 ? 1 : -1;
      manualFold[i % 64] = manualFold[i % 64]! + sign * raw1536[i]!;
    }
    const manualFoldNorm = l2Norm(manualFold);
    for (let i = 0; i < 64; i += 1) {
      expect(fold1[i]).toBeCloseTo(manualFold[i]! / manualFoldNorm, 12);
    }

    // folded_l2 that cancels out to zero vector must fail closed
    const cancelling128 = [...makeVector(64, (i) => i + 1), ...makeVector(64, (i) => i + 1)];
    const cancellingProvider = new HttpEmbeddingProvider({
      baseUrl: 'https://api.example.com/v1',
      model: 'cancel-model',
      projectionMode: 'folded_l2',
      fetchFn: async () => jsonResponse({ data: [{ embedding: cancelling128 }] }),
    });
    await expect(cancellingProvider.embed('cancel')).rejects.toMatchObject({
      name: 'OpcError',
      code: 'VALIDATION_ERROR',
    });
  });

  it('fails closed on invalid constructor options', () => {
    expect(
      () => new HttpEmbeddingProvider({ baseUrl: '', model: 'text-embedding-3-small' }),
    ).toThrow(OpcError);
    expect(
      () => new HttpEmbeddingProvider({ baseUrl: '   ', model: 'text-embedding-3-small' }),
    ).toThrow(OpcError);
    expect(
      () => new HttpEmbeddingProvider({ baseUrl: 'not-a-url', model: 'text-embedding-3-small' }),
    ).toThrow(OpcError);
    expect(
      () =>
        new HttpEmbeddingProvider({
          baseUrl: 'ftp://api.example.com/v1',
          model: 'text-embedding-3-small',
        }),
    ).toThrow(OpcError);
    expect(
      () =>
        new HttpEmbeddingProvider({
          baseUrl: 'file:///etc/passwd',
          model: 'text-embedding-3-small',
        }),
    ).toThrow(OpcError);
    expect(
      () => new HttpEmbeddingProvider({ baseUrl: 'https://api.example.com/v1', model: '   ' }),
    ).toThrow(OpcError);
    expect(
      () =>
        new HttpEmbeddingProvider({
          baseUrl: 'https://api.example.com/v1',
          model: 'm',
          providerId: '  ',
        }),
    ).toThrow(OpcError);
    expect(
      () =>
        new HttpEmbeddingProvider({
          baseUrl: 'https://api.example.com/v1',
          model: 'm',
          indexVersion: '  ',
        }),
    ).toThrow(OpcError);
    expect(
      () =>
        new HttpEmbeddingProvider({
          baseUrl: 'https://api.example.com/v1',
          model: 'm',
          timeoutMs: 0,
        }),
    ).toThrow(OpcError);
    expect(
      () =>
        new HttpEmbeddingProvider({
          baseUrl: 'https://api.example.com/v1',
          model: 'm',
          timeoutMs: -100,
        }),
    ).toThrow(OpcError);
    expect(
      () =>
        new HttpEmbeddingProvider({
          baseUrl: 'https://api.example.com/v1',
          model: 'm',
          timeoutMs: 1.5,
        }),
    ).toThrow(OpcError);
    expect(
      () =>
        new HttpEmbeddingProvider({
          baseUrl: 'https://api.example.com/v1',
          model: 'm',
          timeoutMs: 120_001,
        }),
    ).toThrow(OpcError);
    expect(
      () =>
        new HttpEmbeddingProvider({
          baseUrl: 'https://api.example.com/v1',
          model: 'm',
          projectionMode: 'pca' as EmbeddingProjectionMode,
        }),
    ).toThrow(OpcError);
  });

  it('fails closed on empty text, HTTP errors, network errors, timeouts, invalid JSON, missing embedding, non-finite values, and zero vectors', async () => {
    const spyFetch = vi.fn<FetchLike>();
    const baseProvider = new HttpEmbeddingProvider({
      baseUrl: 'https://api.example.com/v1',
      model: 'text-embedding-3-small',
      fetchFn: spyFetch,
    });

    await expect(baseProvider.embed('')).rejects.toMatchObject({
      name: 'OpcError',
      code: 'VALIDATION_ERROR',
    });
    await expect(baseProvider.embed('   \t\n  ')).rejects.toMatchObject({
      name: 'OpcError',
      code: 'VALIDATION_ERROR',
    });
    expect(spyFetch).not.toHaveBeenCalled();

    // HTTP 500 returns fixed status-based error with zero upstream body text
    const http500Provider = new HttpEmbeddingProvider({
      baseUrl: 'https://api.example.com/v1',
      model: 'text-embedding-3-small',
      apiKey: 'sk-super-secret-xyz',
      fetchFn: async () =>
        jsonResponse({ error: { message: 'boom with sk-super-secret-xyz' } }, 500),
    });
    await expect(http500Provider.embed('hello')).rejects.toSatisfy((err: unknown) => {
      expect(err).toBeInstanceOf(OpcError);
      const opcErr = err as OpcError;
      expect(opcErr.code).toBe('UNKNOWN_EXTERNAL_EFFECT');
      expect(opcErr.message).toBe('Embedding provider returned HTTP 500');
      expect(opcErr.details).toEqual({
        providerId: DEFAULT_HTTP_EMBEDDING_PROVIDER_ID,
        status: 500,
      });
      expect(opcErr.message).not.toContain('sk-super-secret-xyz');
      expect(opcErr.message).not.toContain('boom');
      return true;
    });

    // HTTP 401 -> UNAUTHORIZED without leaking upstream response body
    const http401Provider = new HttpEmbeddingProvider({
      baseUrl: 'https://api.example.com/v1',
      model: 'text-embedding-3-small',
      fetchFn: async () => jsonResponse({ error: 'invalid key' }, 401),
    });
    await expect(http401Provider.embed('hello')).rejects.toMatchObject({
      name: 'OpcError',
      code: 'UNAUTHORIZED',
      message: 'Embedding provider returned HTTP 401',
      details: {
        providerId: DEFAULT_HTTP_EMBEDDING_PROVIDER_ID,
        status: 401,
      },
    });

    // Timeout abort via AbortController
    const timeoutProvider = new HttpEmbeddingProvider({
      baseUrl: 'https://api.example.com/v1',
      model: 'text-embedding-3-small',
      timeoutMs: 30,
      fetchFn: async (_url, init) =>
        await new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            reject(new Error('Aborted'));
          });
        }),
    });
    await expect(timeoutProvider.embed('slow request')).rejects.toMatchObject({
      name: 'OpcError',
      code: 'UNKNOWN_EXTERNAL_EFFECT',
      message: 'Embedding provider request timed out',
      details: {
        providerId: DEFAULT_HTTP_EMBEDDING_PROVIDER_ID,
        timeoutMs: 30,
      },
    });

    // Network failure returns fixed transport-category error without raw exception text
    const networkFailProvider = new HttpEmbeddingProvider({
      baseUrl: 'https://api.example.com/v1',
      model: 'text-embedding-3-small',
      fetchFn: async () => {
        throw new Error('ECONNREFUSED');
      },
    });
    await expect(networkFailProvider.embed('hello')).rejects.toMatchObject({
      name: 'OpcError',
      code: 'UNKNOWN_EXTERNAL_EFFECT',
      message: 'Embedding provider network request failed',
      details: {
        providerId: DEFAULT_HTTP_EMBEDDING_PROVIDER_ID,
      },
    });

    // Invalid JSON
    const badJsonProvider = new HttpEmbeddingProvider({
      baseUrl: 'https://api.example.com/v1',
      model: 'text-embedding-3-small',
      fetchFn: async () => new Response('not-json{{{', { status: 200 }),
    });
    await expect(badJsonProvider.embed('hello')).rejects.toMatchObject({
      name: 'OpcError',
      code: 'UNKNOWN_EXTERNAL_EFFECT',
      message: 'Embedding provider returned unreadable or invalid JSON response',
      details: {
        providerId: DEFAULT_HTTP_EMBEDDING_PROVIDER_ID,
      },
    });

    // Missing data[0].embedding
    const missingDataProvider = new HttpEmbeddingProvider({
      baseUrl: 'https://api.example.com/v1',
      model: 'text-embedding-3-small',
      fetchFn: async () => jsonResponse({ data: [] }),
    });
    await expect(missingDataProvider.embed('hello')).rejects.toMatchObject({
      name: 'OpcError',
      code: 'UNKNOWN_EXTERNAL_EFFECT',
    });

    // Non-finite values (JSON 1e309 -> Infinity, null, string, and norm-overflow 1e200)
    const rawBodies: readonly string[] = [
      // Valid JSON number literal 1e309 parses to JS Infinity -> exercises !Number.isFinite(val)
      `{"data":[{"embedding":[${makeVector(64, (i) => (i === 5 ? 1 : 1)).map((v, i) => (i === 5 ? '1e309' : String(v))).join(',')}]}]}`,
      // JSON null element -> exercises typeof val !== 'number'
      JSON.stringify({ data: [{ embedding: makeVector(64, (i) => (i === 10 ? Number.NaN : 1)) }] }),
      // String element -> exercises typeof val !== 'number'
      JSON.stringify({
        data: [
          {
            embedding: makeVector(64, () => 1).map((v, i) => (i === 3 ? '1.0' : v)),
          },
        ],
      }),
      // Finite values whose sum-of-squares overflows to Infinity -> exercises !Number.isFinite(norm)
      JSON.stringify({ data: [{ embedding: makeVector(64, () => 1e200) }] }),
    ];

    for (const rawJsonBody of rawBodies) {
      const nonFiniteProvider = new HttpEmbeddingProvider({
        baseUrl: 'https://api.example.com/v1',
        model: 'text-embedding-3-small',
        fetchFn: async () =>
          new Response(rawJsonBody, {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          }),
      });
      await expect(nonFiniteProvider.embed('hello')).rejects.toMatchObject({
        name: 'OpcError',
        code: 'VALIDATION_ERROR',
      });
    }

    // Zero-norm vector
    const zeroVec = new Array<number>(64).fill(0);
    const zeroProvider = new HttpEmbeddingProvider({
      baseUrl: 'https://api.example.com/v1',
      model: 'text-embedding-3-small',
      fetchFn: async () => jsonResponse({ data: [{ embedding: zeroVec }] }),
    });
    await expect(zeroProvider.embed('hello')).rejects.toMatchObject({
      name: 'OpcError',
      code: 'VALIDATION_ERROR',
    });
  });

  it('never leaks upstream HTTP 500 body secrets across the 512-char boundary or raw transport/body-read exception text (F-002)', async () => {
    const secret = 'sk-Zx9Qw7Kp4Mn2Vr8Lt6Yb3Jf5Hc1Gd0';
    const upstreamMarker = 'UPSTREAM_PRIVATE_DIAGNOSTIC_QUX_ZZZ';
    const padding = 'Q'.repeat(505);

    const assertNoSubstringLeak = (err: unknown, forbiddenStrings: readonly string[]): void => {
      expect(err).toBeInstanceOf(OpcError);
      const opcErr = err as OpcError;
      const serializedDetails = JSON.stringify(opcErr.details ?? {});
      for (const forbidden of forbiddenStrings) {
        for (let i = 0; i <= forbidden.length - 4; i += 1) {
          const chunk = forbidden.slice(i, i + 4);
          expect(opcErr.message).not.toContain(chunk);
          expect(serializedDetails).not.toContain(chunk);
        }
      }
    };

    // (a) HTTP 500 echoing API key crossing the 512-char boundary (505 padding + full secret)
    const boundaryResponse = new Response(`${padding}${secret} ${upstreamMarker}`, {
      status: 500,
      headers: { 'Content-Type': 'text/plain' },
    });
    const textSpy = vi.spyOn(boundaryResponse, 'text');
    const boundary500Provider = new HttpEmbeddingProvider({
      baseUrl: 'https://api.example.com/v1',
      model: 'text-embedding-3-small',
      apiKey: secret,
      fetchFn: async () => boundaryResponse,
    });

    let caught500: unknown;
    try {
      await boundary500Provider.embed('hello');
    } catch (err: unknown) {
      caught500 = err;
    }
    expect(textSpy).not.toHaveBeenCalled();
    expect(caught500).toMatchObject({
      name: 'OpcError',
      code: 'UNKNOWN_EXTERNAL_EFFECT',
      message: 'Embedding provider returned HTTP 500',
      details: {
        providerId: DEFAULT_HTTP_EMBEDDING_PROVIDER_ID,
        status: 500,
      },
    });
    assertNoSubstringLeak(caught500, [secret, upstreamMarker, 'QQQQ']);

    // (b1) Transport error rejecting with raw secret & exception message
    const transportMsg = `connection failed with bearer ${secret}`;
    const transportProvider = new HttpEmbeddingProvider({
      baseUrl: 'https://api.example.com/v1',
      model: 'text-embedding-3-small',
      apiKey: secret,
      fetchFn: async () => {
        throw new Error(transportMsg);
      },
    });

    let caughtTransport: unknown;
    try {
      await transportProvider.embed('hello');
    } catch (err: unknown) {
      caughtTransport = err;
    }
    expect(caughtTransport).toMatchObject({
      name: 'OpcError',
      code: 'UNKNOWN_EXTERNAL_EFFECT',
      message: 'Embedding provider network request failed',
      details: {
        providerId: DEFAULT_HTTP_EMBEDDING_PROVIDER_ID,
      },
    });
    assertNoSubstringLeak(caughtTransport, [secret, 'connection', 'bearer']);

    // (b2) Body-read error where response.text() / response.json() throws with secret
    const bodyReadErrMsg = `stream read aborted bearer ${secret}`;
    const bodyReadErrorProvider = new HttpEmbeddingProvider({
      baseUrl: 'https://api.example.com/v1',
      model: 'text-embedding-3-small',
      apiKey: secret,
      fetchFn: async () =>
        ({
          ok: true,
          status: 200,
          text: async () => {
            throw new Error(bodyReadErrMsg);
          },
          json: async () => {
            throw new Error(bodyReadErrMsg);
          },
        }) as unknown as Response,
    });

    let caughtBodyRead: unknown;
    try {
      await bodyReadErrorProvider.embed('hello');
    } catch (err: unknown) {
      caughtBodyRead = err;
    }
    expect(caughtBodyRead).toMatchObject({
      name: 'OpcError',
      code: 'UNKNOWN_EXTERNAL_EFFECT',
      message: 'Embedding provider returned unreadable or invalid JSON response',
      details: {
        providerId: DEFAULT_HTTP_EMBEDDING_PROVIDER_ID,
      },
    });
    assertNoSubstringLeak(caughtBodyRead, [secret, 'stream', 'aborted', 'bearer']);

    // (b3) Malformed JSON 200 response containing secret
    const malformedJsonProvider = new HttpEmbeddingProvider({
      baseUrl: 'https://api.example.com/v1',
      model: 'text-embedding-3-small',
      apiKey: secret,
      fetchFn: async () =>
        new Response(`corrupt-payload ${secret} ${upstreamMarker}`, {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
    });

    let caughtBadJson: unknown;
    try {
      await malformedJsonProvider.embed('hello');
    } catch (err: unknown) {
      caughtBadJson = err;
    }
    expect(caughtBadJson).toMatchObject({
      name: 'OpcError',
      code: 'UNKNOWN_EXTERNAL_EFFECT',
      message: 'Embedding provider returned unreadable or invalid JSON response',
      details: {
        providerId: DEFAULT_HTTP_EMBEDDING_PROVIDER_ID,
      },
    });
    assertNoSubstringLeak(caughtBadJson, [secret, upstreamMarker, 'corrupt']);
  });

  it('omits dimensions from request body for truncate_l2 and folded_l2 while sending dimensions: 64 for strict (F-009)', async () => {
    const raw1536 = makeVector(1536, (i) => Math.cos(i * 0.19) + ((i % 5) - 2) * 0.15);
    const raw64 = makeVector(64, (i) => (i + 1) * 0.25);

    const seenPayloads: Array<Record<string, unknown>> = [];
    const rejectDimensionsStub: FetchLike = async (_url, init) => {
      const parsedBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
      seenPayloads.push(parsedBody);
      if ('dimensions' in parsedBody) {
        return jsonResponse({ error: { message: 'dimensions field not supported' } }, 400);
      }
      return jsonResponse({ data: [{ embedding: raw1536 }] });
    };

    const truncateProvider = new HttpEmbeddingProvider({
      baseUrl: 'https://api.example.com/v1',
      model: 'bge-large-zh',
      projectionMode: 'truncate_l2',
      fetchFn: rejectDimensionsStub,
    });
    const truncVec = await truncateProvider.embed('truncate without dimensions');
    expect(truncVec).toHaveLength(64);
    expect(l2Norm(truncVec)).toBeCloseTo(1, 10);
    expect('dimensions' in seenPayloads[0]!).toBe(false);

    const foldedProvider = new HttpEmbeddingProvider({
      baseUrl: 'https://api.example.com/v1',
      model: 'bge-large-zh',
      projectionMode: 'folded_l2',
      fetchFn: rejectDimensionsStub,
    });
    const foldVec = await foldedProvider.embed('folded without dimensions');
    expect(foldVec).toHaveLength(64);
    expect(l2Norm(foldVec)).toBeCloseTo(1, 10);
    expect('dimensions' in seenPayloads[1]!).toBe(false);

    // strict mode MUST send dimensions: 64 (so the dimensions-rejecting stub returns HTTP 400)
    const strictAgainstRejectStub = new HttpEmbeddingProvider({
      baseUrl: 'https://api.example.com/v1',
      model: 'text-embedding-3-small',
      projectionMode: 'strict',
      fetchFn: rejectDimensionsStub,
    });
    await expect(strictAgainstRejectStub.embed('strict with dimensions')).rejects.toMatchObject({
      name: 'OpcError',
      message: 'Embedding provider returned HTTP 400',
      details: {
        providerId: DEFAULT_HTTP_EMBEDDING_PROVIDER_ID,
        status: 400,
      },
    });
    expect(seenPayloads[2]!['dimensions']).toBe(64);

    // strict mode succeeds against an upstream that accepts dimensions: 64
    let strictAcceptedBody: Record<string, unknown> | undefined;
    const strictAcceptProvider = new HttpEmbeddingProvider({
      baseUrl: 'https://api.example.com/v1',
      model: 'text-embedding-3-small',
      projectionMode: 'strict',
      fetchFn: async (_url, init) => {
        strictAcceptedBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
        return jsonResponse({ data: [{ embedding: raw64 }] });
      },
    });
    const strictVec = await strictAcceptProvider.embed('strict accepted');
    expect(strictVec).toHaveLength(64);
    expect(l2Norm(strictVec)).toBeCloseTo(1, 10);
    expect(strictAcceptedBody?.['dimensions']).toBe(64);
  });

  it('validates maxResponseBytes and maxVectorLength constructor bounds fail-closed', () => {
    expect(DEFAULT_HTTP_EMBEDDING_MAX_RESPONSE_BYTES).toBe(1_048_576);
    expect(DEFAULT_HTTP_EMBEDDING_MAX_VECTOR_LENGTH).toBe(16_384);

    for (const badResponseBytes of [0, -1, 1023, 1024.5, 16 * 1024 * 1024 + 1, Number.NaN]) {
      expect(
        () =>
          new HttpEmbeddingProvider({
            baseUrl: 'https://api.example.com/v1',
            model: 'm',
            maxResponseBytes: badResponseBytes,
          }),
      ).toThrow(OpcError);
    }

    for (const badVectorLen of [0, -10, 63, 64.5, 65_537, Number.POSITIVE_INFINITY]) {
      expect(
        () =>
          new HttpEmbeddingProvider({
            baseUrl: 'https://api.example.com/v1',
            model: 'm',
            maxVectorLength: badVectorLen,
          }),
      ).toThrow(OpcError);
    }

    // Boundary minimum & maximum values succeed cleanly
    expect(
      () =>
        new HttpEmbeddingProvider({
          baseUrl: 'https://api.example.com/v1',
          model: 'm',
          maxResponseBytes: 1_024,
          maxVectorLength: 64,
        }),
    ).not.toThrow();
    expect(
      () =>
        new HttpEmbeddingProvider({
          baseUrl: 'https://api.example.com/v1',
          model: 'm',
          maxResponseBytes: 16 * 1024 * 1024,
          maxVectorLength: 65_536,
        }),
    ).not.toThrow();
  });

  it('rejects oversized Content-Length without reading stream and aborts chunked ReadableStream mid-stream at maxResponseBytes', async () => {
    const secretMarker = 'SECRET_UPSTREAM_BODY_99182';

    // (1) Oversized Content-Length -> cancelled immediately without calling getReader()/text() or pulling a single chunk
    let pullCountContentLength = 0;
    let cancelCountContentLength = 0;
    const unreadStream = new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          pullCountContentLength += 1;
          controller.enqueue(new TextEncoder().encode(secretMarker.repeat(100)));
        },
        cancel() {
          cancelCountContentLength += 1;
        },
      },
      { highWaterMark: 0 },
    );
    const getReaderSpy = vi.spyOn(unreadStream, 'getReader');
    const oversizedHeaderResponse = new Response(unreadStream, {
      status: 200,
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': '2048',
      },
    });
    const textSpyHeader = vi.spyOn(oversizedHeaderResponse, 'text');

    const contentLengthProvider = new HttpEmbeddingProvider({
      baseUrl: 'https://api.example.com/v1',
      model: 'text-embedding-3-small',
      maxResponseBytes: 1_024,
      fetchFn: async () => oversizedHeaderResponse,
    });

    await expect(contentLengthProvider.embed('oversized content-length')).rejects.toSatisfy(
      (err: unknown) => {
        expect(err).toBeInstanceOf(OpcError);
        const opcErr = err as OpcError;
        expect(opcErr.code).toBe('UNKNOWN_EXTERNAL_EFFECT');
        expect(opcErr.message).toBe('Embedding provider response exceeded maximum size limit');
        expect(opcErr.details).toEqual({
          providerId: DEFAULT_HTTP_EMBEDDING_PROVIDER_ID,
          maxResponseBytes: 1_024,
        });
        expect(opcErr.message).not.toContain(secretMarker);
        expect(JSON.stringify(opcErr.details)).not.toContain(secretMarker);
        return true;
      },
    );
    expect(getReaderSpy).not.toHaveBeenCalled();
    expect(textSpyHeader).not.toHaveBeenCalled();
    expect(pullCountContentLength).toBe(0);
    expect(cancelCountContentLength).toBe(1);

    // (2) Chunked ReadableStream with NO Content-Length -> aborted mid-stream once totalBytes > maxResponseBytes
    let chunksPulled = 0;
    let streamCancelled = false;
    const chunkPayload = new TextEncoder().encode(`{"secret":"${secretMarker}","pad":"${'A'.repeat(400)}"}`);
    const infiniteChunkedStream = new ReadableStream<Uint8Array>({
      pull(controller) {
        chunksPulled += 1;
        controller.enqueue(chunkPayload);
      },
      cancel() {
        streamCancelled = true;
      },
    });

    const chunkedProvider = new HttpEmbeddingProvider({
      baseUrl: 'https://api.example.com/v1',
      model: 'text-embedding-3-small',
      maxResponseBytes: 1_024,
      fetchFn: async () =>
        new Response(infiniteChunkedStream, {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
    });

    await expect(chunkedProvider.embed('oversized chunked stream')).rejects.toSatisfy(
      (err: unknown) => {
        expect(err).toBeInstanceOf(OpcError);
        const opcErr = err as OpcError;
        expect(opcErr.code).toBe('UNKNOWN_EXTERNAL_EFFECT');
        expect(opcErr.message).toBe('Embedding provider response exceeded maximum size limit');
        expect(opcErr.details).toEqual({
          providerId: DEFAULT_HTTP_EMBEDDING_PROVIDER_ID,
          maxResponseBytes: 1_024,
        });
        expect(opcErr.message).not.toContain(secretMarker);
        return true;
      },
    );
    expect(streamCancelled).toBe(true);
    // Each chunk is ~440 bytes; crossing 1024 happens on chunk 3 (with at most 1 pre-buffered HWM chunk)
    expect(chunksPulled).toBeLessThanOrEqual(4);

    // (3) Fallback stub Response with body === null exceeding maxResponseBytes also fails closed
    const nullBodyOversizedProvider = new HttpEmbeddingProvider({
      baseUrl: 'https://api.example.com/v1',
      model: 'text-embedding-3-small',
      maxResponseBytes: 1_024,
      fetchFn: async () =>
        ({
          ok: true,
          status: 200,
          body: null,
          headers: new Headers(),
          text: async () => `${secretMarker}${'X'.repeat(1_500)}`,
        }) as unknown as Response,
    });

    await expect(nullBodyOversizedProvider.embed('oversized stub response')).rejects.toMatchObject({
      name: 'OpcError',
      code: 'UNKNOWN_EXTERNAL_EFFECT',
      message: 'Embedding provider response exceeded maximum size limit',
      details: {
        providerId: DEFAULT_HTTP_EMBEDDING_PROVIDER_ID,
        maxResponseBytes: 1_024,
      },
    });
  });

  it('rejects oversized vector arrays (> maxVectorLength) and anomalous payloads fail-closed with zero leakage', async () => {
    const secretMarker = 'LEAK_GUARD_TOKEN_7731';

    // (1) Oversized vector array (> maxVectorLength) rejected BEFORE projection/normalization
    const hugeVector = makeVector(256, (i) => (i % 5) + 1);
    for (const mode of ['strict', 'folded_l2', 'truncate_l2'] as readonly EmbeddingProjectionMode[]) {
      const cappedProvider = new HttpEmbeddingProvider({
        baseUrl: 'https://api.example.com/v1',
        model: 'oversized-vec-model',
        projectionMode: mode,
        maxVectorLength: 128,
        fetchFn: async () => jsonResponse({ data: [{ embedding: hugeVector }] }),
      });

      await expect(cappedProvider.embed('oversized vector')).rejects.toMatchObject({
        name: 'OpcError',
        code: 'VALIDATION_ERROR',
        message: 'Embedding vector length exceeds configured maximum',
        details: {
          providerId: DEFAULT_HTTP_EMBEDDING_PROVIDER_ID,
          model: 'oversized-vec-model',
          actualDimensions: 256,
          maxVectorLength: 128,
        },
      });
    }

    // (2) Anomalous structural payloads: data.length === 2, data[0] === null, non-object JSON [], "ok", 123
    const valid64 = makeVector(64, (i) => i + 1);
    const structuralPayloads: readonly string[] = [
      JSON.stringify({
        data: [
          { embedding: valid64, secret: secretMarker },
          { embedding: valid64, secret: secretMarker },
        ],
      }),
      JSON.stringify({ data: [null], secret: secretMarker }),
      JSON.stringify({ data: ['not-an-object'], secret: secretMarker }),
      JSON.stringify([secretMarker]),
      JSON.stringify(`ok ${secretMarker}`),
      JSON.stringify(123),
      JSON.stringify(null),
    ];

    for (const payloadText of structuralPayloads) {
      const provider = new HttpEmbeddingProvider({
        baseUrl: 'https://api.example.com/v1',
        model: 'text-embedding-3-small',
        fetchFn: async () =>
          new Response(payloadText, {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          }),
      });
      await expect(provider.embed('anomalous structure')).rejects.toSatisfy((err: unknown) => {
        expect(err).toBeInstanceOf(OpcError);
        const opcErr = err as OpcError;
        expect(opcErr.code).toBe('UNKNOWN_EXTERNAL_EFFECT');
        expect(opcErr.message).not.toContain(secretMarker);
        expect(JSON.stringify(opcErr.details ?? {})).not.toContain(secretMarker);
        return true;
      });
    }

    // (3) Nested array, +Infinity, -Infinity via JSON payloads
    const badVectorJsonBodies: readonly string[] = [
      JSON.stringify({
        data: [
          {
            embedding: makeVector(64, () => 1).map((v, i) => (i === 4 ? [1, 2] : v)),
          },
        ],
      }),
      `{"data":[{"embedding":[${makeVector(64, () => 1)
        .map((v, i) => (i === 2 ? '1e309' : String(v)))
        .join(',')}]}]}`,
      `{"data":[{"embedding":[${makeVector(64, () => 1)
        .map((v, i) => (i === 7 ? '-1e309' : String(v)))
        .join(',')}]}]}`,
    ];

    for (const rawJson of badVectorJsonBodies) {
      const provider = new HttpEmbeddingProvider({
        baseUrl: 'https://api.example.com/v1',
        model: 'text-embedding-3-small',
        fetchFn: async () =>
          new Response(rawJson, {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          }),
      });
      await expect(provider.embed('bad vector element')).rejects.toMatchObject({
        name: 'OpcError',
        code: 'VALIDATION_ERROR',
      });
    }

    // (4) Sparse array `new Array(64)` and JS `Number.NaN` rejected fail-closed
    const parseSpy = vi.spyOn(JSON, 'parse');
    try {
      const sparseVec = new Array<number>(64);
      sparseVec[0] = 1;
      parseSpy.mockReturnValueOnce({ data: [{ embedding: sparseVec }] });
      const sparseProvider = new HttpEmbeddingProvider({
        baseUrl: 'https://api.example.com/v1',
        model: 'text-embedding-3-small',
        fetchFn: async () => jsonResponse({ ok: true }),
      });
      await expect(sparseProvider.embed('sparse array')).rejects.toMatchObject({
        name: 'OpcError',
        code: 'VALIDATION_ERROR',
        message: expect.stringContaining('sparse array'),
      });

      const nanVec = makeVector(64, (i) => (i === 12 ? Number.NaN : 1));
      parseSpy.mockReturnValueOnce({ data: [{ embedding: nanVec }] });
      const nanProvider = new HttpEmbeddingProvider({
        baseUrl: 'https://api.example.com/v1',
        model: 'text-embedding-3-small',
        fetchFn: async () => jsonResponse({ ok: true }),
      });
      await expect(nanProvider.embed('nan vector')).rejects.toMatchObject({
        name: 'OpcError',
        code: 'VALIDATION_ERROR',
        message: expect.stringContaining('not a finite number'),
      });
    } finally {
      parseSpy.mockRestore();
    }
  });
});

describe('GAP-CODE-12: createProductionServerDepsFromEnv & server embedding wiring consistency', () => {
  const dummyPool = {} as NonNullable<ProductionServerEnvOverrides['pool']>;
  const baseEnv = {
    OPC_DISABLE_DOCKER: '1',
  };

  it('defaults to DeterministicEmbeddingProvider when OPC_EMBEDDING_PROVIDER is unset or empty, honoring OPC_EMBEDDING_INDEX_VERSION', () => {
    const unsetDeps = createProductionServerDepsFromEnv(
      { ...baseEnv },
      { pool: dummyPool, autoStartWorkers: false },
    );
    expect(unsetDeps.embeddingProvider).toBeInstanceOf(DeterministicEmbeddingProvider);
    expect(unsetDeps.embeddingProvider?.describe()).toEqual({
      providerId: 'deterministic-offline',
      indexVersion: DEFAULT_DETERMINISTIC_INDEX_VERSION,
      dimensions: 64,
      transport: 'local',
    });

    const emptyDeps = createProductionServerDepsFromEnv(
      {
        ...baseEnv,
        OPC_EMBEDDING_PROVIDER: '   ',
        OPC_EMBEDDING_INDEX_VERSION: 'det-custom-v2',
      },
      { pool: dummyPool, autoStartWorkers: false },
    );
    expect(emptyDeps.embeddingProvider).toBeInstanceOf(DeterministicEmbeddingProvider);
    expect(emptyDeps.embeddingProvider?.describe()).toEqual({
      providerId: 'deterministic-offline',
      indexVersion: 'det-custom-v2',
      dimensions: 64,
      transport: 'local',
    });
  });

  it('configures DeterministicEmbeddingProvider when OPC_EMBEDDING_PROVIDER=deterministic', () => {
    const deps = createProductionServerDepsFromEnv(
      {
        ...baseEnv,
        OPC_EMBEDDING_PROVIDER: '  Deterministic  ',
        OPC_EMBEDDING_INDEX_VERSION: 'det-v3-64d',
      },
      { pool: dummyPool, autoStartWorkers: false },
    );
    expect(deps.embeddingProvider).toBeInstanceOf(DeterministicEmbeddingProvider);
    expect(deps.embeddingProvider?.describe()).toEqual({
      providerId: 'deterministic-offline',
      indexVersion: 'det-v3-64d',
      dimensions: 64,
      transport: 'local',
    });
  });

  it('configures HttpEmbeddingProvider when OPC_EMBEDDING_PROVIDER=http and fails closed when required config is missing or invalid', () => {
    const deps = createProductionServerDepsFromEnv(
      {
        ...baseEnv,
        OPC_EMBEDDING_PROVIDER: 'http',
        OPC_EMBEDDING_BASE_URL: 'https://embeddings.example.com/v1',
        OPC_EMBEDDING_MODEL: 'text-embedding-3-small',
        OPC_EMBEDDING_API_KEY: 'sk-test-key',
        OPC_EMBEDDING_PROVIDER_ID: 'corp-openai',
        OPC_EMBEDDING_PROJECTION_MODE: 'folded_l2',
        OPC_EMBEDDING_TIMEOUT_MS: '25000',
      },
      { pool: dummyPool, autoStartWorkers: false },
    );
    expect(deps.embeddingProvider).toBeInstanceOf(HttpEmbeddingProvider);
    expect(deps.embeddingProvider?.describe()).toEqual({
      providerId: 'corp-openai',
      indexVersion: 'http:text-embedding-3-small:64d:folded_l2',
      dimensions: 64,
      transport: 'external',
    });

    // Missing OPC_EMBEDDING_BASE_URL fails closed
    expect(() =>
      createProductionServerDepsFromEnv(
        {
          ...baseEnv,
          OPC_EMBEDDING_PROVIDER: 'http',
          OPC_EMBEDDING_MODEL: 'text-embedding-3-small',
        },
        { pool: dummyPool, autoStartWorkers: false },
      ),
    ).toThrow(OpcError);

    // Missing OPC_EMBEDDING_MODEL fails closed
    expect(() =>
      createProductionServerDepsFromEnv(
        {
          ...baseEnv,
          OPC_EMBEDDING_PROVIDER: 'http',
          OPC_EMBEDDING_BASE_URL: 'https://embeddings.example.com/v1',
        },
        { pool: dummyPool, autoStartWorkers: false },
      ),
    ).toThrow(OpcError);

    // Invalid base URL fails closed
    expect(() =>
      createProductionServerDepsFromEnv(
        {
          ...baseEnv,
          OPC_EMBEDDING_PROVIDER: 'http',
          OPC_EMBEDDING_BASE_URL: 'ftp://invalid.example.com',
          OPC_EMBEDDING_MODEL: 'text-embedding-3-small',
        },
        { pool: dummyPool, autoStartWorkers: false },
      ),
    ).toThrow(OpcError);

    // Invalid timeout fails closed
    expect(() =>
      createProductionServerDepsFromEnv(
        {
          ...baseEnv,
          OPC_EMBEDDING_PROVIDER: 'http',
          OPC_EMBEDDING_BASE_URL: 'https://embeddings.example.com/v1',
          OPC_EMBEDDING_MODEL: 'text-embedding-3-small',
          OPC_EMBEDDING_TIMEOUT_MS: 'not-a-number',
        },
        { pool: dummyPool, autoStartWorkers: false },
      ),
    ).toThrow(OpcError);

    // Invalid projection mode fails closed
    expect(() =>
      createProductionServerDepsFromEnv(
        {
          ...baseEnv,
          OPC_EMBEDDING_PROVIDER: 'http',
          OPC_EMBEDDING_BASE_URL: 'https://embeddings.example.com/v1',
          OPC_EMBEDDING_MODEL: 'text-embedding-3-small',
          OPC_EMBEDDING_PROJECTION_MODE: 'unsupported_mode',
        },
        { pool: dummyPool, autoStartWorkers: false },
      ),
    ).toThrow(OpcError);

    // Valid OPC_EMBEDDING_MAX_RESPONSE_BYTES and OPC_EMBEDDING_MAX_VECTOR_LENGTH accepted
    const boundedDeps = createProductionServerDepsFromEnv(
      {
        ...baseEnv,
        OPC_EMBEDDING_PROVIDER: 'http',
        OPC_EMBEDDING_BASE_URL: 'https://embeddings.example.com/v1',
        OPC_EMBEDDING_MODEL: 'text-embedding-3-small',
        OPC_EMBEDDING_MAX_RESPONSE_BYTES: '65536',
        OPC_EMBEDDING_MAX_VECTOR_LENGTH: '4096',
      },
      { pool: dummyPool, autoStartWorkers: false },
    );
    expect(boundedDeps.embeddingProvider).toBeInstanceOf(HttpEmbeddingProvider);

    // Invalid OPC_EMBEDDING_MAX_RESPONSE_BYTES (non-numeric, below min, above max) fails closed
    for (const badBytes of ['abc', '-5', '512', '1024.5', '999999999']) {
      expect(() =>
        createProductionServerDepsFromEnv(
          {
            ...baseEnv,
            OPC_EMBEDDING_PROVIDER: 'http',
            OPC_EMBEDDING_BASE_URL: 'https://embeddings.example.com/v1',
            OPC_EMBEDDING_MODEL: 'text-embedding-3-small',
            OPC_EMBEDDING_MAX_RESPONSE_BYTES: badBytes,
          },
          { pool: dummyPool, autoStartWorkers: false },
        ),
      ).toThrow(OpcError);
    }

    // Invalid OPC_EMBEDDING_MAX_VECTOR_LENGTH (non-numeric, below 64, above 65536) fails closed
    for (const badLen of ['abc', '0', '32', '128.5', '100000']) {
      expect(() =>
        createProductionServerDepsFromEnv(
          {
            ...baseEnv,
            OPC_EMBEDDING_PROVIDER: 'http',
            OPC_EMBEDDING_BASE_URL: 'https://embeddings.example.com/v1',
            OPC_EMBEDDING_MODEL: 'text-embedding-3-small',
            OPC_EMBEDDING_MAX_VECTOR_LENGTH: badLen,
          },
          { pool: dummyPool, autoStartWorkers: false },
        ),
      ).toThrow(OpcError);
    }
  });

  it('sets embeddingProvider to null for none/disabled/off, fails closed on unknown provider, and honors explicit overrides including null', () => {
    for (const disabledValue of ['none', 'DISABLED', ' off ']) {
      const deps = createProductionServerDepsFromEnv(
        {
          ...baseEnv,
          OPC_EMBEDDING_PROVIDER: disabledValue,
        },
        { pool: dummyPool, autoStartWorkers: false },
      );
      expect(deps.embeddingProvider).toBeNull();
    }

    // Unrecognized OPC_EMBEDDING_PROVIDER fails closed
    expect(() =>
      createProductionServerDepsFromEnv(
        {
          ...baseEnv,
          OPC_EMBEDDING_PROVIDER: 'mystery-provider',
        },
        { pool: dummyPool, autoStartWorkers: false },
      ),
    ).toThrow(OpcError);

    // Explicit override: null wins even when env would create deterministic
    const overrideNullDeps = createProductionServerDepsFromEnv(
      { ...baseEnv, OPC_EMBEDDING_PROVIDER: 'deterministic' },
      { pool: dummyPool, autoStartWorkers: false, embeddingProvider: null },
    );
    expect(overrideNullDeps.embeddingProvider).toBeNull();

    // Explicit provider override wins even when env has incomplete http settings
    const customProvider = new DeterministicEmbeddingProvider({ indexVersion: 'override-v1' });
    const overrideProviderDeps = createProductionServerDepsFromEnv(
      { ...baseEnv, OPC_EMBEDDING_PROVIDER: 'http' },
      { pool: dummyPool, autoStartWorkers: false, embeddingProvider: customProvider },
    );
    expect(overrideProviderDeps.embeddingProvider).toBe(customProvider);
  });

  it('createOpcServer fails closed on embedding routes when embeddingProvider is null and wires shared provider when omitted', async () => {
    const authPool = {
      query: async () => ({
        rows: [
          {
            company_id: '11111111-1111-4111-8111-111111111111',
            principal_id: '22222222-2222-4222-8222-222222222222',
            kind: 'FOUNDER',
          },
        ],
      }),
    } as unknown as NonNullable<ProductionServerEnvOverrides['pool']>;

    const disabledApp = createOpcServer({
      pool: authPool,
      embeddingProvider: null,
      backgroundWorkers: { enabled: true, autoStart: false },
    });

    try {
      expect(getOpcServerBackgroundRuntime(disabledApp)).toBeDefined();

      const headers = {
        authorization: 'Bearer test-token-for-disabled-embedding',
        'content-type': 'application/json',
      };

      const proposeRes = await disabledApp.inject({
        method: 'POST',
        url: '/api/memory/propose',
        headers,
        payload: {
          scopeRef: 'company:general',
          purpose: 'ops',
          kind: 'semantic',
          epistemicType: 'Fact',
          title: 'Test fact',
          contentText: 'Should reject when embeddings are disabled',
          sourceRef: 'unit-test',
          idempotencyKey: 'idem-propose-disabled-1',
        },
      });
      expect(proposeRes.statusCode).toBe(400);
      expect(proposeRes.json()).toMatchObject({
        error: {
          code: 'VALIDATION_ERROR',
          message: expect.stringContaining('OPC_EMBEDDING_PROVIDER=none'),
        },
      });

      const ragRes = await disabledApp.inject({
        method: 'POST',
        url: '/api/memory/rag',
        headers,
        payload: { queryText: 'test query' },
      });
      expect(ragRes.statusCode).toBe(400);
      expect(ragRes.json()).toMatchObject({
        error: {
          code: 'VALIDATION_ERROR',
          message: expect.stringContaining('OPC_EMBEDDING_PROVIDER=none'),
        },
      });

      const expWriteRes = await disabledApp.inject({
        method: 'POST',
        url: '/api/execution-rag/experiences',
        headers,
        payload: {
          scopeRef: 'company:general',
          purpose: 'ops',
          outcomeKind: 'SUCCESS',
          summaryText: 'Recorded experience',
          costMicroUsd: '100',
          durationMs: 50,
          idempotencyKey: 'idem-exp-disabled-1',
        },
      });
      expect(expWriteRes.statusCode).toBe(400);
      expect(expWriteRes.json()).toMatchObject({
        error: {
          code: 'VALIDATION_ERROR',
          message: expect.stringContaining('OPC_EMBEDDING_PROVIDER=none'),
        },
      });

      const expQueryRes = await disabledApp.inject({
        method: 'POST',
        url: '/api/execution-rag/query',
        headers,
        payload: { queryText: 'experience search' },
      });
      expect(expQueryRes.statusCode).toBe(400);
      expect(expQueryRes.json()).toMatchObject({
        error: {
          code: 'VALIDATION_ERROR',
          message: expect.stringContaining('OPC_EMBEDDING_PROVIDER=none'),
        },
      });
    } finally {
      await disabledApp.close();
    }

    // Default createOpcServer (embeddingProvider omitted) boots cleanly with shared deterministic provider
    const defaultApp = createOpcServer({
      pool: authPool,
      backgroundWorkers: { enabled: true, autoStart: false },
    });
    try {
      expect(getOpcServerBackgroundRuntime(defaultApp)).toBeDefined();
    } finally {
      await defaultApp.close();
    }
  });
});
