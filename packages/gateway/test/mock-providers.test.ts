import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { OpcError, canonicalizeJson, nonNegativeMicroUsd } from '@opc/shared';
import {
  HOLDOUT_NEWS_BATCH_V1,
  MockMcpServer,
  MockModelProvider,
  type CapabilitySupport,
  type CodingRuntimePort,
  type McpGatewayPort,
  type ModelGatewayPort,
  type ModelStreamEvent,
  type SandboxRunnerPort,
} from '../src/index.js';

describe('MockModelProvider', () => {
  it('streams deterministic chunks and reports exact BigInt usage with zero network calls', async () => {
    const provider = new MockModelProvider({
      providerId: 'mock-openai',
      modelId: 'mock-gpt-4o-mini',
      chunks: ['Hello, ', 'OPC ', 'OS!'],
      inputTokens: 42,
      outputTokens: 7,
      costMicroUsd: nonNegativeMicroUsd(1_250n),
    });

    const port: ModelGatewayPort = provider;
    const caps = port.describe();
    expect(caps.providerId).toBe('mock-openai');
    expect(caps.modelId).toBe('mock-gpt-4o-mini');
    expect(caps.supportsStreaming).toBe(true);

    const events: ModelStreamEvent[] = [];
    for await (const event of port.invokeStream({
      requestId: 'req-1',
      messages: [{ role: 'user', content: 'Say hello' }],
    })) {
      events.push(event);
    }

    const chunkTexts = events
      .filter((e): e is Extract<ModelStreamEvent, { type: 'chunk' }> => e.type === 'chunk')
      .map((e) => e.delta);
    expect(chunkTexts).toEqual(['Hello, ', 'OPC ', 'OS!']);

    const usageEvents = events.filter(
      (e): e is Extract<ModelStreamEvent, { type: 'usage' }> => e.type === 'usage',
    );
    expect(usageEvents).toHaveLength(1);
    expect(usageEvents[0]?.usage).toEqual({
      inputTokens: 42,
      outputTokens: 7,
      costMicroUsd: nonNegativeMicroUsd(1_250n),
    });

    const doneEvents = events.filter(
      (e): e is Extract<ModelStreamEvent, { type: 'done' }> => e.type === 'done',
    );
    expect(doneEvents).toHaveLength(1);
    expect(doneEvents[0]?.fullText).toBe('Hello, OPC OS!');
    expect(doneEvents[0]?.finishReason).toBe('stop');
    expect(doneEvents[0]?.usage.costMicroUsd).toBe(1_250n);
    expect(typeof doneEvents[0]?.usage.costMicroUsd).toBe('bigint');
    expect(provider.getCalls()).toHaveLength(1);
  });

  it('throws OpcError(UNKNOWN_EXTERNAL_EFFECT) after emitting partial chunks when faultMode is drop_mid_stream', async () => {
    const provider = new MockModelProvider({
      chunks: ['part-1-', 'part-2-', 'part-3'],
      faultMode: 'drop_mid_stream',
      dropAfterChunks: 2,
    });

    const receivedChunks: string[] = [];
    let caughtError: unknown;

    try {
      for await (const event of provider.invokeStream({
        requestId: 'req-drop',
        messages: [{ role: 'user', content: 'Stream something' }],
      })) {
        if (event.type === 'chunk') {
          receivedChunks.push(event.delta);
        }
      }
    } catch (err: unknown) {
      caughtError = err;
    }

    expect(receivedChunks).toEqual(['part-1-', 'part-2-']);
    expect(caughtError).toBeInstanceOf(OpcError);
    expect((caughtError as OpcError).code).toBe('UNKNOWN_EXTERNAL_EFFECT');
  });

  it('injects malformed JSON text when faultMode is malformed_json', async () => {
    const provider = new MockModelProvider({
      faultMode: 'malformed_json',
    });

    let fullText = '';
    for await (const event of provider.invokeStream({
      requestId: 'req-bad-json',
      messages: [{ role: 'user', content: 'Return JSON' }],
      responseFormat: { type: 'json_object' },
    })) {
      if (event.type === 'chunk') {
        fullText += event.delta;
      }
    }

    expect(fullText.length).toBeGreaterThan(0);
    expect(() => JSON.parse(fullText)).toThrow(SyntaxError);
  });

  it('aborts stream cleanly when AbortSignal is triggered', async () => {
    const provider = new MockModelProvider({
      chunks: ['chunk-1', 'chunk-2', 'chunk-3'],
      chunkDelayMs: 50,
    });

    const controller = new AbortController();
    const receivedChunks: string[] = [];
    let caughtError: unknown;

    try {
      for await (const event of provider.invokeStream(
        {
          requestId: 'req-abort',
          messages: [{ role: 'user', content: 'Wait and abort' }],
        },
        controller.signal,
      )) {
        if (event.type === 'chunk') {
          receivedChunks.push(event.delta);
          controller.abort();
        }
      }
    } catch (err: unknown) {
      caughtError = err;
    }

    expect(receivedChunks).toEqual(['chunk-1']);
    expect(caughtError).toBeInstanceOf(Error);
    expect((caughtError as Error).name).toBe('AbortError');
  });
});

describe('MockMcpServer', () => {
  it('lists T0 text.dedupe_lines tool and executes it deterministically', async () => {
    const server = new MockMcpServer();
    const port: McpGatewayPort = server;

    const tools = await port.listTools();
    const dedupeTool = tools.find((tool) => tool.name === 'text.dedupe_lines');
    expect(dedupeTool).toBeDefined();
    expect(dedupeTool?.riskTier).toBe('T0');
    expect(dedupeTool?.idempotent).toBe(true);

    const result = await port.callTool({
      callId: 'call-1',
      toolName: 'text.dedupe_lines',
      arguments: { text: 'alpha\nbeta\nalpha\n' },
    });

    expect(result.isError).toBe(false);
    expect(result.output).toEqual({
      text: 'alpha\nbeta\n',
      removedCount: 1,
    });
    expect(server.getCalls()).toHaveLength(1);
  });

  it('supports scripted unknown_effect and tool_error fault modes', async () => {
    const unknownServer = new MockMcpServer({ faultMode: 'unknown_effect' });
    await expect(
      unknownServer.callTool({
        callId: 'call-unknown',
        toolName: 'text.dedupe_lines',
        arguments: { text: 'a\na\n' },
      }),
    ).rejects.toMatchObject({
      name: 'OpcError',
      code: 'UNKNOWN_EXTERNAL_EFFECT',
    });

    const errorServer = new MockMcpServer({ faultMode: 'tool_error' });
    const errorResult = await errorServer.callTool({
      callId: 'call-err',
      toolName: 'text.dedupe_lines',
      arguments: { text: 'a\na\n' },
    });
    expect(errorResult.isError).toBe(true);
  });

  it('respects AbortSignal cancellation', async () => {
    const server = new MockMcpServer({ delayMs: 50 });
    const controller = new AbortController();
    controller.abort();

    await expect(
      server.callTool(
        {
          callId: 'call-aborted',
          toolName: 'text.dedupe_lines',
          arguments: { text: 'alpha\nalpha\n' },
        },
        controller.signal,
      ),
    ).rejects.toMatchObject({ name: 'AbortError' });
  });
});

describe('HOLDOUT_NEWS_BATCH_V1', () => {
  it('is deeply frozen with 10 synthetic news items including duplicates and near-duplicates', () => {
    expect(Object.isFrozen(HOLDOUT_NEWS_BATCH_V1)).toBe(true);
    expect(Object.isFrozen(HOLDOUT_NEWS_BATCH_V1.items)).toBe(true);
    expect(HOLDOUT_NEWS_BATCH_V1.items).toHaveLength(10);

    for (const item of HOLDOUT_NEWS_BATCH_V1.items) {
      expect(Object.isFrozen(item)).toBe(true);
      expect(Object.isFrozen(item.tags)).toBe(true);
    }

    const exactDuplicates = HOLDOUT_NEWS_BATCH_V1.items.filter(
      (item) => item.duplicateKind === 'exact_duplicate',
    );
    const nearDuplicates = HOLDOUT_NEWS_BATCH_V1.items.filter(
      (item) => item.duplicateKind === 'near_duplicate',
    );
    expect(exactDuplicates.length).toBeGreaterThanOrEqual(1);
    expect(nearDuplicates.length).toBeGreaterThanOrEqual(1);
  });

  it('exposes a stable, verified SHA-256 digest matching expectedCanonicalOutput', () => {
    expect(Object.isFrozen(HOLDOUT_NEWS_BATCH_V1.expectedCanonicalOutput)).toBe(true);
    expect(Object.isFrozen(HOLDOUT_NEWS_BATCH_V1.expectedCanonicalOutput.dedupedItems)).toBe(true);

    const computedSha256 = createHash('sha256')
      .update(canonicalizeJson(HOLDOUT_NEWS_BATCH_V1.expectedCanonicalOutput), 'utf8')
      .digest('hex');

    expect(HOLDOUT_NEWS_BATCH_V1.expectedContentSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(computedSha256).toBe(HOLDOUT_NEWS_BATCH_V1.expectedContentSha256);

    expect(() => {
      (HOLDOUT_NEWS_BATCH_V1.items as unknown[]).push({} as never);
    }).toThrow(TypeError);
  });
});

describe('Port type contracts', () => {
  it('exports SandboxRunnerPort and CodingRuntimePort with explicit CapabilitySupport', () => {
    const supportValues: readonly CapabilitySupport[] = ['supported', 'unsupported', 'unknown'];
    expect(supportValues).toEqual(['supported', 'unsupported', 'unknown']);

    const runtimeStub: CodingRuntimePort = {
      describe: () => ({
        runtimeId: 'stub-runtime',
        lifecycle: {
          start: 'supported',
          status: 'supported',
          events: 'unsupported',
          checkpoint: 'unknown',
          resume: 'unsupported',
          cancel: 'supported',
          artifacts: 'supported',
          usage: 'unknown',
          health: 'supported',
          cleanup: 'supported',
        },
      }),
      runTask: async (req) => ({
        taskId: req.taskId,
        status: 'completed',
        summary: 'done',
        exitCode: 0,
        artifacts: [],
        usage: { durationMs: 1 },
      }),
    };

    const sandboxStub: SandboxRunnerPort = {
      run: async (req) => ({
        runId: req.runId,
        exitCode: 0,
        stdout: '',
        stderr: '',
        timedOut: false,
        durationMs: 1,
        outputs: {},
      }),
    };

    expect(runtimeStub.describe().lifecycle.checkpoint).toBe('unknown');
    expect(typeof sandboxStub.run).toBe('function');
  });
});
