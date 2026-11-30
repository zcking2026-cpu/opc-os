import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { OpcError, nonNegativeMicroUsd } from '@opc/shared';
import {
  ManagedMcpGateway,
  createSandboxScriptTool,
  type McpGatewayPort,
  type SandboxRunnerPort,
} from '../src/index.js';

describe('ManagedMcpGateway', () => {
  it('ships built-in T0 text.dedupe_lines tool and executes it deterministically at zero cost', async () => {
    const gateway = new ManagedMcpGateway();
    const port: McpGatewayPort = gateway;

    const tools = await port.listTools();
    const dedupe = tools.find((tool) => tool.name === 'text.dedupe_lines');
    expect(dedupe).toBeDefined();
    expect(dedupe?.riskTier).toBe('T0');
    expect(dedupe?.idempotent).toBe(true);

    const result = await port.callTool({
      callId: 'call-dedupe-1',
      toolName: 'text.dedupe_lines',
      arguments: { text: 'alpha\nbeta\nalpha\n' },
    });

    expect(result.callId).toBe('call-dedupe-1');
    expect(result.toolName).toBe('text.dedupe_lines');
    expect(result.isError).toBe(false);
    expect(result.output).toEqual({
      text: 'alpha\nbeta\n',
      removedCount: 1,
    });
    expect(result.costMicroUsd).toBe(nonNegativeMicroUsd(0n));
    expect(result.durationMs).toBeGreaterThanOrEqual(0);
  });

  it('rejects malformed arguments via Zod with OpcError(VALIDATION_ERROR)', async () => {
    const gateway = new ManagedMcpGateway();

    await expect(
      gateway.callTool({
        callId: 'call-bad-type',
        toolName: 'text.dedupe_lines',
        arguments: { text: 123 },
      }),
    ).rejects.toMatchObject({
      name: 'OpcError',
      code: 'VALIDATION_ERROR',
    });

    await expect(
      gateway.callTool({
        callId: 'call-extra-prop',
        toolName: 'text.dedupe_lines',
        arguments: { text: 'ok', extra: true },
      }),
    ).rejects.toMatchObject({
      name: 'OpcError',
      code: 'VALIDATION_ERROR',
    });
  });

  it('rejects unknown tools with OpcError(NOT_FOUND_OR_FORBIDDEN)', async () => {
    const gateway = new ManagedMcpGateway();

    await expect(
      gateway.callTool({
        callId: 'call-missing',
        toolName: 'does.not.exist',
        arguments: {},
      }),
    ).rejects.toMatchObject({
      name: 'OpcError',
      code: 'NOT_FOUND_OR_FORBIDDEN',
    });
  });

  it('registers typed tools, enforces timeoutMs and AbortSignal, and records MicroUsd cost', async () => {
    const gateway = new ManagedMcpGateway({ defaultTimeoutMs: 50 });

    gateway.registerTool({
      name: 'math.add',
      description: 'Adds two integers',
      inputSchema: z.object({ a: z.number().int(), b: z.number().int() }).strict(),
      sideEffect: 'read',
      defaultCostMicroUsd: nonNegativeMicroUsd(25n),
      execute: ({ a, b }) => ({ sum: a + b }),
    });

    gateway.registerTool({
      name: 'slow.write',
      description: 'Simulates a slow side-effecting write tool',
      inputSchema: z.object({ delayMs: z.number().int().positive() }).strict(),
      sideEffect: 'write',
      execute: async ({ delayMs }, ctx) => {
        await new Promise<void>((resolve, reject) => {
          const timer = setTimeout(resolve, delayMs);
          ctx.signal.addEventListener(
            'abort',
            () => {
              clearTimeout(timer);
              reject(new DOMException('Aborted', 'AbortError'));
            },
            { once: true },
          );
        });
        return { ok: true };
      },
    });

    const addRes = await gateway.callTool({
      callId: 'call-add',
      toolName: 'math.add',
      arguments: { a: 4, b: 9 },
    });
    expect(addRes.isError).toBe(false);
    expect(addRes.output).toEqual({ sum: 13 });
    expect(addRes.costMicroUsd).toBe(25n);

    await expect(
      gateway.callTool({
        callId: 'call-timeout',
        toolName: 'slow.write',
        arguments: { delayMs: 500 },
      }),
    ).rejects.toMatchObject({
      name: 'OpcError',
      code: 'UNKNOWN_EXTERNAL_EFFECT',
    });

    const controller = new AbortController();
    setTimeout(() => controller.abort(), 10);
    await expect(
      gateway.callTool(
        {
          callId: 'call-abort',
          toolName: 'slow.write',
          arguments: { delayMs: 500 },
        },
        controller.signal,
      ),
    ).rejects.toMatchObject({
      name: 'AbortError',
    });
  });

  it('bridges SandboxRunnerPort via createSandboxScriptTool', async () => {
    const capturedCalls: string[] = [];
    const sandboxStub: SandboxRunnerPort = {
      run: async (req) => {
        capturedCalls.push(req.runId);
        return {
          runId: req.runId,
          exitCode: 0,
          stdout: `ran:${req.command.join(' ')}`,
          stderr: '',
          timedOut: false,
          durationMs: 12,
          outputs: { 'out.txt': 'hello' },
        };
      },
    };

    const gateway = new ManagedMcpGateway();
    gateway.registerTool(createSandboxScriptTool(sandboxStub));

    const tools = await gateway.listTools();
    const sandboxTool = tools.find((t) => t.name === 'sandbox.run_script');
    expect(sandboxTool).toBeDefined();
    expect(sandboxTool?.riskTier).toBe('T2');
    expect(sandboxTool?.idempotent).toBe(false);

    const res = await gateway.callTool({
      callId: 'call-sb-1',
      toolName: 'sandbox.run_script',
      arguments: {
        command: ['python3', '-c', 'print("hi")'],
        outputFilePaths: ['out.txt'],
      },
    });

    expect(capturedCalls).toEqual(['call-sb-1']);
    expect(res.isError).toBe(false);
    expect(res.output).toEqual({
      exitCode: 0,
      stdout: 'ran:python3 -c print("hi")',
      stderr: '',
      timedOut: false,
      durationMs: 12,
      outputs: { 'out.txt': 'hello' },
    });
  });

  it('preserves OpcError thrown directly by tool execution', async () => {
    const gateway = new ManagedMcpGateway();
    gateway.registerTool({
      name: 'fail.opc',
      description: 'Throws OpcError',
      inputSchema: z.object({}).strict(),
      sideEffect: 'write',
      execute: () => {
        throw new OpcError('FORBIDDEN', 'Denied by downstream policy');
      },
    });

    await expect(
      gateway.callTool({
        callId: 'call-fail',
        toolName: 'fail.opc',
        arguments: {},
      }),
    ).rejects.toMatchObject({
      name: 'OpcError',
      code: 'FORBIDDEN',
    });
  });

  it('does not fire abort on context.signal when callTool completes successfully', async () => {
    const gateway = new ManagedMcpGateway({ defaultTimeoutMs: 500 });
    let capturedSignal: AbortSignal | undefined;
    let abortEventCount = 0;

    gateway.registerTool({
      name: 'signal.observe',
      description: 'Observes context.signal across successful completion',
      inputSchema: z.object({}).strict(),
      sideEffect: 'read',
      execute: (_args, ctx) => {
        capturedSignal = ctx.signal;
        ctx.signal.addEventListener('abort', () => {
          abortEventCount += 1;
        });
        return { ok: true };
      },
    });

    const callerController = new AbortController();
    const res = await gateway.callTool(
      {
        callId: 'call-signal-ok',
        toolName: 'signal.observe',
        arguments: {},
      },
      callerController.signal,
    );

    expect(res.isError).toBe(false);
    expect(capturedSignal).toBeDefined();
    expect(capturedSignal?.aborted).toBe(false);
    expect(abortEventCount).toBe(0);
  });
});
