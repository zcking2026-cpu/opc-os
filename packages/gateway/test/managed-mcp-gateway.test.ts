import { describe, expect, it, vi } from 'vitest';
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
    expect(
      (sandboxTool?.inputSchema['properties'] as Record<string, unknown> | undefined)?.[
        'networkMode'
      ],
    ).toEqual({ const: 'none' });

    await expect(
      gateway.callTool({
        callId: 'call-sb-restricted',
        toolName: 'sandbox.run_script',
        arguments: {
          command: ['python3', '-c', 'print("hi")'],
          networkMode: 'restricted',
        },
      }),
    ).rejects.toMatchObject({
      name: 'OpcError',
      code: 'VALIDATION_ERROR',
    });
    expect(capturedCalls).toEqual([]);

    const res = await gateway.callTool({
      callId: 'call-sb-1',
      toolName: 'sandbox.run_script',
      arguments: {
        command: ['python3', '-c', 'print("hi")'],
        networkMode: 'none',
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

  it('isolates company-scoped tools between tenants while preserving global built-in tools', async () => {
    const gateway = new ManagedMcpGateway({ defaultTimeoutMs: 100 });

    gateway.registerCompanyTool('company-a', {
      name: 'tenant.secret',
      description: 'Company A private read tool',
      inputSchema: z.object({ key: z.string().min(1) }).strict(),
      sideEffect: 'read',
      defaultCostMicroUsd: nonNegativeMicroUsd(10n),
      execute: ({ key }) => ({ owner: 'company-a', key }),
    });

    gateway.registerCompanyTool('company-b', {
      name: 'tenant.secret',
      description: 'Company B private write tool',
      inputSchema: z.object({ key: z.string().min(1) }).strict(),
      sideEffect: 'write',
      defaultCostMicroUsd: nonNegativeMicroUsd(20n),
      execute: ({ key }) => ({ owner: 'company-b', key }),
    });

    gateway.registerCompanyTool('company-a', {
      name: 'company_a.only',
      description: 'Exclusive to company A',
      inputSchema: z.object({}).strict(),
      sideEffect: 'read',
      execute: () => ({ exclusive: 'a' }),
    });

    // Duplicate registration in the same company fails with VALIDATION_ERROR.
    expect(() =>
      gateway.registerCompanyTool('company-a', {
        name: 'company_a.only',
        description: 'Duplicate',
        inputSchema: z.object({}).strict(),
        sideEffect: 'read',
        execute: () => ({}),
      }),
    ).toThrowError(OpcError);

    // Invalid/empty companyId fails closed with VALIDATION_ERROR.
    expect(() => gateway.hasCompanyTool('   ', 'text.dedupe_lines')).toThrowError(OpcError);
    await expect(gateway.listToolsForCompany('')).rejects.toMatchObject({
      name: 'OpcError',
      code: 'VALIDATION_ERROR',
    });
    expect(() => gateway.forCompany('  ')).toThrowError(OpcError);

    // Global scope does NOT see tenant tools.
    expect(gateway.hasTool('tenant.secret')).toBe(false);
    expect(gateway.hasTool('company_a.only')).toBe(false);
    const globalNames = (await gateway.listTools()).map((t) => t.name);
    expect(globalNames).toContain('text.dedupe_lines');
    expect(globalNames).not.toContain('tenant.secret');
    expect(globalNames).not.toContain('company_a.only');
    await expect(
      gateway.callTool({
        callId: 'call-global-leak',
        toolName: 'tenant.secret',
        arguments: { key: 'k' },
      }),
    ).rejects.toMatchObject({
      name: 'OpcError',
      code: 'NOT_FOUND_OR_FORBIDDEN',
    });

    // Company A sees its own tools + global built-ins; Company B cannot see company_a.only.
    expect(gateway.hasCompanyTool('company-a', 'text.dedupe_lines')).toBe(true);
    expect(gateway.hasScopedCompanyTool('company-a', 'text.dedupe_lines')).toBe(false);
    expect(gateway.hasScopedCompanyTool('company-a', 'company_a.only')).toBe(true);
    expect(gateway.hasCompanyTool('company-b', 'company_a.only')).toBe(false);
    expect(gateway.hasScopedCompanyTool('company-b', 'company_a.only')).toBe(false);

    expect(gateway.isDeterministicReadOnlyToolForCompany('company-a', 'tenant.secret')).toBe(true);
    expect(gateway.isDeterministicReadOnlyToolForCompany('company-b', 'tenant.secret')).toBe(false);
    expect(gateway.isDeterministicReadOnlyToolForCompany('company-b', 'text.dedupe_lines')).toBe(
      true,
    );

    const toolsA = await gateway.listToolsForCompany('company-a');
    const toolsB = await gateway.listToolsForCompany('company-b');
    expect(toolsA.map((t) => t.name)).toContain('company_a.only');
    expect(toolsA.map((t) => t.name)).toContain('text.dedupe_lines');
    expect(toolsB.map((t) => t.name)).not.toContain('company_a.only');
    expect(toolsB.map((t) => t.name)).toContain('tenant.secret');

    // Executing same-name tool resolves to each company's own implementation.
    const resA = await gateway.callToolForCompany('company-a', {
      callId: 'call-a-1',
      toolName: 'tenant.secret',
      arguments: { key: 'alpha' },
    });
    expect(resA.output).toEqual({ owner: 'company-a', key: 'alpha' });
    expect(resA.costMicroUsd).toBe(10n);

    const resB = await gateway.callToolForCompany('company-b', {
      callId: 'call-b-1',
      toolName: 'tenant.secret',
      arguments: { key: 'beta' },
    });
    expect(resB.output).toEqual({ owner: 'company-b', key: 'beta' });
    expect(resB.costMicroUsd).toBe(20n);

    // Company B cannot invoke Company A's exclusive tool.
    await expect(
      gateway.callToolForCompany('company-b', {
        callId: 'call-b-forbidden',
        toolName: 'company_a.only',
        arguments: {},
      }),
    ).rejects.toMatchObject({
      name: 'OpcError',
      code: 'NOT_FOUND_OR_FORBIDDEN',
    });

    // Company A overriding a same-name global tool affects ONLY Company A.
    gateway.replaceCompanyTool('company-a', {
      name: 'text.dedupe_lines',
      description: 'Company A custom dedupe override',
      inputSchema: z.object({ text: z.string() }).strict(),
      sideEffect: 'write',
      execute: ({ text }) => ({ text: `custom-a:${text}`, removedCount: 0 }),
    });

    expect(gateway.isDeterministicReadOnlyToolForCompany('company-a', 'text.dedupe_lines')).toBe(
      false,
    );
    expect(gateway.isDeterministicReadOnlyToolForCompany('company-b', 'text.dedupe_lines')).toBe(
      true,
    );
    expect(gateway.isDeterministicReadOnlyTool('text.dedupe_lines')).toBe(true);

    const overrideA = await gateway.callToolForCompany('company-a', {
      callId: 'call-override-a',
      toolName: 'text.dedupe_lines',
      arguments: { text: 'x\nx\n' },
    });
    expect(overrideA.output).toEqual({ text: 'custom-a:x\nx\n', removedCount: 0 });

    const builtinB = await gateway.callToolForCompany('company-b', {
      callId: 'call-builtin-b',
      toolName: 'text.dedupe_lines',
      arguments: { text: 'x\nx\n' },
    });
    expect(builtinB.output).toEqual({ text: 'x\n', removedCount: 1 });

    // Unregistering in Company A removes ONLY Company A's scoped tool and never affects Company B or global.
    expect(gateway.unregisterCompanyTool('company-a', 'tenant.secret')).toBe(true);
    expect(gateway.hasCompanyTool('company-a', 'tenant.secret')).toBe(false);
    expect(gateway.hasScopedCompanyTool('company-b', 'tenant.secret')).toBe(true);
    expect(gateway.unregisterCompanyTool('company-a', 'text.dedupe_lines')).toBe(true);
    expect(gateway.hasScopedCompanyTool('company-a', 'text.dedupe_lines')).toBe(false);
    expect(gateway.hasCompanyTool('company-a', 'text.dedupe_lines')).toBe(true);
    expect(gateway.unregisterCompanyTool('company-a', 'text.dedupe_lines')).toBe(false);
    expect(gateway.hasTool('text.dedupe_lines')).toBe(true);

    // Company A falls back to built-in text.dedupe_lines once override is unregistered.
    const restoredA = await gateway.callToolForCompany('company-a', {
      callId: 'call-restored-a',
      toolName: 'text.dedupe_lines',
      arguments: { text: 'y\ny\n' },
    });
    expect(restoredA.output).toEqual({ text: 'y\n', removedCount: 1 });
  });

  it('exposes a tenant-scoped adapter via forCompany(companyId)', async () => {
    const gateway = new ManagedMcpGateway();
    const viewA = gateway.forCompany('company-a');
    const viewB = gateway.forCompany('company-b');

    viewA.replaceTool({
      name: 'crm.lookup',
      description: 'Lookup CRM record for A',
      inputSchema: z.object({ id: z.string() }).strict(),
      sideEffect: 'read',
      execute: ({ id }) => ({ tenant: 'A', id }),
    });

    expect(viewA.hasTool('crm.lookup')).toBe(true);
    expect(viewA.hasTool('text.dedupe_lines')).toBe(true);
    expect(viewA.isDeterministicReadOnlyTool('crm.lookup')).toBe(true);
    expect(viewB.hasTool('crm.lookup')).toBe(false);
    expect(viewB.isDeterministicReadOnlyTool('crm.lookup')).toBe(false);

    const listA = await viewA.listTools();
    const listB = await viewB.listTools();
    expect(listA.some((t) => t.name === 'crm.lookup')).toBe(true);
    expect(listB.some((t) => t.name === 'crm.lookup')).toBe(false);

    const callA = await viewA.callTool({
      callId: 'call-view-a',
      toolName: 'crm.lookup',
      arguments: { id: '42' },
    });
    expect(callA.output).toEqual({ tenant: 'A', id: '42' });

    await expect(
      viewB.callTool({
        callId: 'call-view-b',
        toolName: 'crm.lookup',
        arguments: { id: '42' },
      }),
    ).rejects.toMatchObject({
      name: 'OpcError',
      code: 'NOT_FOUND_OR_FORBIDDEN',
    });

    // viewB cannot unregister viewA's tool or built-in global tools.
    expect(viewB.unregisterTool('crm.lookup')).toBe(false);
    expect(viewB.unregisterTool('text.dedupe_lines')).toBe(false);
    expect(viewA.hasTool('crm.lookup')).toBe(true);
    expect(gateway.hasTool('text.dedupe_lines')).toBe(true);

    // viewA can unregister its own tool cleanly.
    expect(viewA.unregisterTool('crm.lookup')).toBe(true);
    expect(viewA.hasTool('crm.lookup')).toBe(false);
  });

  it('excludes global tools with tenantVisible: false from tenant views while preserving unscoped access and listTools spy', async () => {
    const gateway = new ManagedMcpGateway();
    const listToolsSpy = vi.spyOn(gateway, 'listTools');

    gateway.replaceTool({
      name: 'mcp.legacy.readonly',
      description: 'Legacy unscoped external read-only tool',
      inputSchema: z.object({ q: z.string() }).strict(),
      sideEffect: 'read',
      riskTier: 'T0',
      idempotent: true,
      tenantVisible: false,
      execute: ({ q }) => ({ scope: 'legacy-global', q }),
    });

    // Unscoped legacy methods still see and execute the tool normally.
    expect(gateway.hasTool('mcp.legacy.readonly')).toBe(true);
    expect(gateway.isDeterministicReadOnlyTool('mcp.legacy.readonly')).toBe(true);
    const unscopedList = await gateway.listTools();
    expect(unscopedList.some((t) => t.name === 'mcp.legacy.readonly')).toBe(true);
    const unscopedRes = await gateway.callTool({
      callId: 'call-legacy-unscoped',
      toolName: 'mcp.legacy.readonly',
      arguments: { q: 'ok' },
    });
    expect(unscopedRes.output).toEqual({ scope: 'legacy-global', q: 'ok' });

    // Tenant views NEVER see, inspect, or call global tools marked tenantVisible: false.
    listToolsSpy.mockClear();
    const tenantTools = await gateway.listToolsForCompany('company-a');
    expect(listToolsSpy).toHaveBeenCalledTimes(1);
    expect(tenantTools.some((t) => t.name === 'mcp.legacy.readonly')).toBe(false);
    expect(tenantTools.some((t) => t.name === 'text.dedupe_lines')).toBe(true);

    expect(gateway.hasCompanyTool('company-a', 'mcp.legacy.readonly')).toBe(false);
    expect(gateway.isDeterministicReadOnlyToolForCompany('company-a', 'mcp.legacy.readonly')).toBe(
      false,
    );
    await expect(
      gateway.callToolForCompany('company-a', {
        callId: 'call-legacy-tenant',
        toolName: 'mcp.legacy.readonly',
        arguments: { q: 'blocked' },
      }),
    ).rejects.toMatchObject({
      name: 'OpcError',
      code: 'NOT_FOUND_OR_FORBIDDEN',
    });

    // Tenant-scoped adapter forCompany() enforces the exact same isolation.
    const viewA = gateway.forCompany('company-a');
    expect(viewA.hasTool('mcp.legacy.readonly')).toBe(false);
    expect(viewA.isDeterministicReadOnlyTool('mcp.legacy.readonly')).toBe(false);
    expect((await viewA.listTools()).some((t) => t.name === 'mcp.legacy.readonly')).toBe(false);

    // A company registering its own same-name scoped tool can still use its own binding.
    gateway.replaceCompanyTool('company-a', {
      name: 'mcp.legacy.readonly',
      description: 'Company A private override',
      inputSchema: z.object({ q: z.string() }).strict(),
      sideEffect: 'read',
      riskTier: 'T0',
      idempotent: true,
      execute: ({ q }) => ({ scope: 'company-a', q }),
    });
    expect(gateway.hasCompanyTool('company-a', 'mcp.legacy.readonly')).toBe(true);
    expect(gateway.hasCompanyTool('company-b', 'mcp.legacy.readonly')).toBe(false);
    const companyARes = await gateway.callToolForCompany('company-a', {
      callId: 'call-company-a-own',
      toolName: 'mcp.legacy.readonly',
      arguments: { q: 'mine' },
    });
    expect(companyARes.output).toEqual({ scope: 'company-a', q: 'mine' });
  });

  it('conditionally unregisters company tools only when bindingToken matches', async () => {
    const gateway = new ManagedMcpGateway();

    gateway.replaceCompanyTool('company-a', {
      name: 'skill.dynamic',
      description: 'Version 1 binding',
      inputSchema: z.object({}).strict(),
      sideEffect: 'read',
      bindingToken: 'tok-v1',
      execute: () => ({ version: 1 }),
    });

    // A newer registration replaces v1 with v2.
    gateway.replaceCompanyTool('company-a', {
      name: 'skill.dynamic',
      description: 'Version 2 binding',
      inputSchema: z.object({}).strict(),
      sideEffect: 'read',
      bindingToken: 'tok-v2',
      execute: () => ({ version: 2 }),
    });

    // Stale cleanup using tok-v1 MUST NOT delete tok-v2.
    expect(gateway.unregisterCompanyToolIfTokenMatches('company-a', 'skill.dynamic', 'tok-v1')).toBe(
      false,
    );
    expect(gateway.unregisterCompanyToolIfTokenMatches('company-a', 'skill.dynamic', '')).toBe(
      false,
    );
    expect(gateway.unregisterCompanyToolIfTokenMatches('company-b', 'skill.dynamic', 'tok-v2')).toBe(
      false,
    );
    expect(gateway.hasScopedCompanyTool('company-a', 'skill.dynamic')).toBe(true);

    const activeRes = await gateway.callToolForCompany('company-a', {
      callId: 'call-v2-still-active',
      toolName: 'skill.dynamic',
      arguments: {},
    });
    expect(activeRes.output).toEqual({ version: 2 });

    // Cleanup with the exact matching token removes the tool cleanly.
    expect(gateway.unregisterCompanyToolIfTokenMatches('company-a', 'skill.dynamic', 'tok-v2')).toBe(
      true,
    );
    expect(gateway.hasScopedCompanyTool('company-a', 'skill.dynamic')).toBe(false);
    // Repeated cleanup with same token is a safe no-op.
    expect(gateway.unregisterCompanyToolIfTokenMatches('company-a', 'skill.dynamic', 'tok-v2')).toBe(
      false,
    );

    // Tools registered without a bindingToken are never removed by token-gated unregister.
    const viewA = gateway.forCompany('company-a');
    viewA.replaceTool({
      name: 'skill.untokened',
      description: 'No binding token',
      inputSchema: z.object({}).strict(),
      sideEffect: 'read',
      execute: () => ({ ok: true }),
    });
    expect(viewA.unregisterToolIfTokenMatches('skill.untokened', 'tok-any')).toBe(false);
    expect(viewA.hasTool('skill.untokened')).toBe(true);
  });

  it('rejects non-"none" networkMode ("host"/"bridge"/"container:abc") and smuggled extra keys on sandbox.run_script via strict schema', async () => {
    const sandboxRunSpy = vi.fn(async (req: Parameters<SandboxRunnerPort['run']>[0]) => ({
      runId: req.runId,
      exitCode: 0,
      stdout: '',
      stderr: '',
      timedOut: false,
      durationMs: 1,
      outputs: {},
    }));
    const sandboxStub: SandboxRunnerPort = { run: sandboxRunSpy };

    const gateway = new ManagedMcpGateway();
    gateway.registerTool(createSandboxScriptTool(sandboxStub));

    for (const badNetworkMode of ['host', 'bridge', 'container:abc']) {
      await expect(
        gateway.callTool({
          callId: `call-sb-net-${badNetworkMode}`,
          toolName: 'sandbox.run_script',
          arguments: {
            command: ['python3', '-c', 'print("hi")'],
            networkMode: badNetworkMode,
          },
        }),
      ).rejects.toMatchObject({
        name: 'OpcError',
        code: 'VALIDATION_ERROR',
      });
    }

    for (const extraArgs of [
      { privileged: true },
      { volumes: ['/:/host'] },
      { privileged: true, volumes: ['/:/host'] },
    ]) {
      await expect(
        gateway.callTool({
          callId: 'call-sb-smuggled-key',
          toolName: 'sandbox.run_script',
          arguments: {
            command: ['python3', '-c', 'print("hi")'],
            networkMode: 'none',
            ...extraArgs,
          },
        }),
      ).rejects.toMatchObject({
        name: 'OpcError',
        code: 'VALIDATION_ERROR',
      });
    }

    expect(sandboxRunSpy).not.toHaveBeenCalled();
  });
});
