import { spawn } from 'node:child_process';
import { chmod, mkdtemp, readdir, readFile, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { OpcError } from '@opc/shared';
import {
  HttpMcpTransport,
  ExternalMcpManager,
  HttpModelGateway,
  LocalExternalMcpConfigStore,
  ManagedMcpGateway,
  buildPlaywrightBrowserMcpConfig,
  classifyRemoteTool,
  isPersistableNonSecretEnvEntry,
  isPersistableNonSecretHeaderEntry,
  isPersistablePlaywrightBrowserArgs,
  isSensitiveConfigKey,
  isSensitiveConfigValue,
  parseExternalMcpConfigsJson,
  sanitizeExternalMcpConfigForPersistence,
  validateSanitizedPersistedExternalMcpRecord,
  type ExternalMcpConfigStorePort,
  type ExternalMcpImageCaptureDiagnostic,
  type FetchLike,
  type ModelStreamEvent,
} from '../src/index.js';

const INLINE_STDIO_MCP_SERVER_SCRIPT = `
const readline = require('node:readline');
// Emit noisy non-JSON startup banner to ensure StdioMcpTransport tolerates it cleanly.
process.stdout.write('starting mock mcp server...\\n');
process.stderr.write('mock-mcp-stderr: booted\\n');

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let msg;
  try {
    msg = JSON.parse(trimmed);
  } catch {
    return;
  }
  if (msg.method === 'notifications/initialized') {
    return;
  }
  if (msg.method === 'initialize') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        protocolVersion: '2024-11-05',
        capabilities: { tools: {} },
        serverInfo: { name: 'mock-stdio-mcp', version: '1.0.0' },
      },
    }) + '\\n');
    return;
  }
  if (msg.method === 'tools/list') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        tools: [
          {
            name: 'browser_snapshot',
            description: 'Capture page accessibility snapshot',
            inputSchema: {
              type: 'object',
              properties: {
                selector: { type: 'string', description: 'Optional CSS selector' },
                includeHidden: { type: 'boolean' },
              },
              required: ['selector'],
              additionalProperties: false,
            },
          },
          {
            name: 'browser_click',
            description: 'Click an element on the page',
            inputSchema: {
              type: 'object',
              properties: {
                ref: { type: 'string' },
              },
              required: ['ref'],
            },
          },
        ],
      },
    }) + '\\n');
    return;
  }
  if (msg.method === 'tools/call') {
    const toolName = msg.params && msg.params.name;
    const args = (msg.params && msg.params.arguments) || {};
    if (toolName === 'browser_snapshot') {
      const payloadText = args.selector === 'huge'
        ? '中'.repeat(20000)
        : 'snapshot:' + String(args.selector || 'body');
      process.stdout.write(JSON.stringify({
        jsonrpc: '2.0',
        id: msg.id,
        result: {
          content: [
            { type: 'text', text: payloadText },
            { type: 'image', mimeType: 'image/png', data: 'iVBORw0KGgo=' },
          ],
          isError: false,
        },
      }) + '\\n');
      return;
    }
    if (toolName === 'browser_click') {
      process.stdout.write(JSON.stringify({
        jsonrpc: '2.0',
        id: msg.id,
        result: {
          content: [{ type: 'text', text: 'clicked:' + String(args.ref || '') }],
          isError: false,
        },
      }) + '\\n');
      return;
    }
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: msg.id,
      error: { code: -32602, message: 'Unknown tool: ' + String(toolName) },
    }) + '\\n');
  }
});
`;

describe('ExternalMcpManager, ManagedMcpGateway rawInputSchema & HttpModelGateway tool serialization', () => {
  const managersToClose: ExternalMcpManager[] = [];
  const tempDirsToRemove: string[] = [];

  afterEach(async () => {
    while (managersToClose.length > 0) {
      const mgr = managersToClose.pop();
      if (mgr !== undefined) {
        await mgr.closeAll();
      }
    }
    while (tempDirsToRemove.length > 0) {
      const dir = tempDirsToRemove.pop();
      if (dir !== undefined) {
        await rm(dir, { recursive: true, force: true });
      }
    }
  });

  it('connects a real Stdio MCP child process, preserves rawInputSchema, executes tools with bounded output, and unregisters cleanly on disconnect', async () => {
    const tempBase = await mkdtemp(join(tmpdir(), 'opc-mcp-stdio-'));
    tempDirsToRemove.push(tempBase);
    const profileDir = join(tempBase, 'profile-alpha');

    const gateway = new ManagedMcpGateway();
    const manager = new ExternalMcpManager({
      mcpGateway: gateway,
      browserProfilesBaseDir: tempBase,
    });
    managersToClose.push(manager);

    expect(manager.getBrowserProfilesBaseDir()).toBe(resolve(tempBase));

    const view = await manager.connectServer({
      serverId: 'browser_test',
      displayName: 'Mock Stdio Browser',
      transport: 'stdio',
      command: process.execPath,
      args: ['-e', INLINE_STDIO_MCP_SERVER_SCRIPT],
      preset: 'playwright-browser',
      profileDir,
      timeoutMs: 10_000,
    });

    // Verify persistent profile directory was automatically created.
    const profileStat = await stat(profileDir);
    expect(profileStat.isDirectory()).toBe(true);

    expect(view.serverId).toBe('browser_test');
    expect(view.displayName).toBe('Mock Stdio Browser');
    expect(view.transport).toBe('stdio');
    expect(view.preset).toBe('playwright-browser');
    expect(view.status).toBe('connected');
    expect(view.toolCount).toBe(2);
    expect(view.lastError).toBeNull();
    expect(view.connectedAtIso).not.toBeNull();
    expect(manager.listServers()).toHaveLength(1);

    // Verify tools registered in ManagedMcpGateway with verbatim rawInputSchema and risk tiers.
    const listedTools = await gateway.listTools();
    const snapshotTool = listedTools.find((t) => t.name === 'mcp.browser_test.browser_snapshot');
    const clickTool = listedTools.find((t) => t.name === 'mcp.browser_test.browser_click');

    expect(snapshotTool).toBeDefined();
    expect(snapshotTool?.riskTier).toBe('T1');
    expect(snapshotTool?.idempotent).toBe(true);
    expect(snapshotTool?.description).toContain('[MCP:browser_test]');
    expect(snapshotTool?.description).toContain('CAPTCHA');
    expect(snapshotTool?.inputSchema).toEqual({
      type: 'object',
      properties: {
        selector: { type: 'string', description: 'Optional CSS selector' },
        includeHidden: { type: 'boolean' },
      },
      required: ['selector'],
      additionalProperties: false,
    });

    expect(clickTool).toBeDefined();
    expect(clickTool?.riskTier).toBe('T2');
    expect(clickTool?.idempotent).toBe(false);

    // Execute remote tools through ManagedMcpGateway.callTool.
    const snapshotRes = await gateway.callTool({
      callId: 'call-stdio-snap-1',
      toolName: 'mcp.browser_test.browser_snapshot',
      arguments: { selector: '#main' },
    });
    expect(snapshotRes.isError).toBe(false);
    expect(snapshotRes.output).toEqual({
      text: 'snapshot:#main\n[image: image/png, 12 base64 chars]',
      contentCount: 2,
      isError: false,
    });

    // Verify large multi-byte UTF-8 result is bounded to <= 32 KiB cleanly.
    const hugeRes = await gateway.callTool({
      callId: 'call-stdio-snap-huge',
      toolName: 'mcp.browser_test.browser_snapshot',
      arguments: { selector: 'huge' },
    });
    const hugeText = String(hugeRes.output['text'] ?? '');
    expect(Buffer.byteLength(hugeText, 'utf8')).toBeLessThanOrEqual(32 * 1024);
    expect(hugeText.endsWith('\n...[truncated]')).toBe(true);
    expect(hugeText).not.toContain('\uFFFD');

    const clickRes = await gateway.callTool({
      callId: 'call-stdio-click-1',
      toolName: 'mcp.browser_test.browser_click',
      arguments: { ref: 'btn-submit' },
    });
    expect(clickRes.output).toEqual({
      text: 'clicked:btn-submit',
      contentCount: 1,
      isError: false,
    });

    // Disconnect server and verify tools are completely unregistered, and retries remain idempotent.
    const disconnected = await manager.disconnectServer('browser_test');
    expect(disconnected).toEqual({ removedToolsCount: 2 });
    expect(gateway.hasTool('mcp.browser_test.browser_snapshot')).toBe(false);
    expect(gateway.hasTool('mcp.browser_test.browser_click')).toBe(false);
    expect(manager.listServers()).toHaveLength(0);

    const retryDisconnect = await manager.disconnectServer('browser_test');
    expect(retryDisconnect).toEqual({ removedToolsCount: 0 });
  });

  it('connects Streamable HTTP MCP supporting both JSON and SSE responses, propagates Mcp-Session-Id, opens login URL, and rejects javascript: URLs', async () => {
    const seenRequests: Array<{
      readonly method: string | undefined;
      readonly sessionHeader: string | null;
      readonly customHeader: string | null;
      readonly rpcMethod: string;
      readonly params: unknown;
    }> = [];

    const mockFetch: FetchLike = async (_input, init) => {
      const headers = new Headers(init?.headers);
      const body = JSON.parse(String(init?.body ?? '{}')) as {
        id?: number;
        method: string;
        params?: Record<string, unknown>;
      };

      seenRequests.push({
        method: init?.method,
        sessionHeader: headers.get('mcp-session-id'),
        customHeader: headers.get('x-mcp-token'),
        rpcMethod: body.method,
        params: body.params,
      });

      // 1) initialize -> JSON response setting Mcp-Session-Id
      if (body.method === 'initialize') {
        return new Response(
          JSON.stringify({
            jsonrpc: '2.0',
            id: body.id,
            result: {
              protocolVersion: '2024-11-05',
              capabilities: { tools: {} },
              serverInfo: { name: 'mock-http-mcp', version: '1.0.0' },
            },
          }),
          {
            status: 200,
            headers: {
              'Content-Type': 'application/json',
              'Mcp-Session-Id': 'sess-mcp-42',
            },
          },
        );
      }

      // 2) notifications/initialized -> 202 Accepted
      if (body.method === 'notifications/initialized') {
        return new Response(null, {
          status: 202,
          headers: { 'Mcp-Session-Id': 'sess-mcp-42' },
        });
      }

      // 3) tools/list -> Streamable HTTP text/event-stream SSE response
      if (body.method === 'tools/list') {
        const sseBody = [
          'event: message',
          'data: {"jsonrpc":"2.0","method":"notifications/progress","params":{"progress":1}}',
          '',
          'event: message',
          `data: ${JSON.stringify({
            jsonrpc: '2.0',
            id: body.id,
            result: {
              tools: [
                {
                  name: 'browser_navigate',
                  description: 'Navigate visible browser to a target URL',
                  inputSchema: {
                    type: 'object',
                    properties: { url: { type: 'string', format: 'uri' } },
                    required: ['url'],
                  },
                },
              ],
            },
          })}`,
          '',
        ].join('\n');
        return new Response(sseBody, {
          status: 200,
          headers: {
            'Content-Type': 'text/event-stream; charset=utf-8',
            'Mcp-Session-Id': 'sess-mcp-42',
          },
        });
      }

      // 4) tools/call -> SSE response confirming navigation
      if (body.method === 'tools/call') {
        const args = (body.params?.['arguments'] as Record<string, unknown> | undefined) ?? {};
        const sseBody = `data: ${JSON.stringify({
          jsonrpc: '2.0',
          id: body.id,
          result: {
            content: [{ type: 'text', text: `navigated:${String(args['url'] ?? '')}` }],
            isError: false,
          },
        })}\n\n`;
        return new Response(sseBody, {
          status: 200,
          headers: { 'Content-Type': 'text/event-stream' },
        });
      }

      return new Response('Not found', { status: 404 });
    };

    const gateway = new ManagedMcpGateway();
    const manager = new ExternalMcpManager({
      mcpGateway: gateway,
      fetchFn: mockFetch,
    });
    managersToClose.push(manager);

    const view = await manager.connectServer({
      serverId: 'remote_browser',
      displayName: 'Remote HTTP Browser',
      transport: 'http',
      url: 'https://mcp.example.test/stream',
      headers: { 'X-MCP-Token': 'tok-123' },
      preset: 'playwright-browser',
    });

    expect(view.status).toBe('connected');
    expect(view.toolCount).toBe(1);
    expect(view.tools[0]?.name).toBe('mcp.remote_browser.browser_navigate');
    expect(view.tools[0]?.riskTier).toBe('T1');
    expect(view.tools[0]?.sideEffect).toBe('read');

    // Open a valid HTTPS login URL via openBrowserLoginUrl.
    const loginRes = await manager.openBrowserLoginUrl(
      'remote_browser',
      'https://auth.example.com/login',
    );
    expect(loginRes).toEqual({
      serverId: 'remote_browser',
      url: 'https://auth.example.com/login',
      toolName: 'mcp.remote_browser.browser_navigate',
    });

    // Verify Mcp-Session-Id propagation across subsequent requests and custom header forwarding.
    expect(seenRequests.map((r) => r.rpcMethod)).toEqual([
      'initialize',
      'notifications/initialized',
      'tools/list',
      'tools/call',
    ]);
    expect(seenRequests[0]?.sessionHeader).toBeNull();
    expect(seenRequests[1]?.sessionHeader).toBe('sess-mcp-42');
    expect(seenRequests[2]?.sessionHeader).toBe('sess-mcp-42');
    expect(seenRequests[3]?.sessionHeader).toBe('sess-mcp-42');
    expect(seenRequests.every((r) => r.customHeader === 'tok-123')).toBe(true);
    expect(seenRequests[3]?.params).toEqual({
      name: 'browser_navigate',
      arguments: { url: 'https://auth.example.com/login' },
    });

    // Reject javascript: and file: URLs cleanly before invoking tool.
    await expect(
      manager.openBrowserLoginUrl('remote_browser', 'javascript:alert(1)'),
    ).rejects.toMatchObject({
      name: 'OpcError',
      code: 'VALIDATION_ERROR',
    });

    await expect(
      manager.openBrowserLoginUrl('remote_browser', 'file:///etc/passwd'),
    ).rejects.toMatchObject({
      name: 'OpcError',
      code: 'VALIDATION_ERROR',
    });

    // Confirm rejected URLs never sent a network request.
    expect(seenRequests).toHaveLength(4);
  });

  it('builds headed Playwright browser MCP config with persistent profile and rejects path traversal', () => {
    const baseDir = resolve(tmpdir(), 'opc-pw-profiles-test');
    const cfg = buildPlaywrightBrowserMcpConfig({
      baseProfilesDir: baseDir,
      serverId: 'browser',
      profileName: 'founder_main',
      browser: 'msedge',
    });

    expect(cfg.serverId).toBe('browser');
    expect(cfg.displayName).toBe('Managed Browser (founder_main)');
    expect(cfg.transport).toBe('stdio');
    expect(cfg.preset).toBe('playwright-browser');
    expect(cfg.command).toBe(process.platform === 'win32' ? 'npx.cmd' : 'npx');
    expect(cfg.profileDir).toBe(resolve(baseDir, 'founder_main'));
    expect(cfg.args).toEqual([
      '-y',
      '@playwright/mcp@latest',
      '--user-data-dir',
      resolve(baseDir, 'founder_main'),
      '--browser',
      'msedge',
    ]);
    expect(cfg.args).not.toContain('--headless');

    // Reject path traversal and invalid profile/server identifiers.
    expect(() =>
      buildPlaywrightBrowserMcpConfig({
        baseProfilesDir: baseDir,
        profileName: '../escape',
      }),
    ).toThrow(OpcError);

    expect(() =>
      buildPlaywrightBrowserMcpConfig({
        baseProfilesDir: baseDir,
        profileName: 'sub/dir',
      }),
    ).toThrow(OpcError);

    expect(() =>
      buildPlaywrightBrowserMcpConfig({
        baseProfilesDir: baseDir,
        serverId: '../bad',
      }),
    ).toThrow(OpcError);

    // Sanity-check remote tool classification & env JSON parsing helper.
    expect(classifyRemoteTool('browser_snapshot')).toEqual({ sideEffect: 'read', riskTier: 'T1' });
    expect(classifyRemoteTool('browser_navigate')).toEqual({ sideEffect: 'read', riskTier: 'T1' });
    expect(classifyRemoteTool('browser_click')).toEqual({ sideEffect: 'write', riskTier: 'T2' });
    expect(classifyRemoteTool('browser_fill_form')).toEqual({ sideEffect: 'write', riskTier: 'T2' });

    const parsedConfigs = parseExternalMcpConfigsJson(
      JSON.stringify([
        {
          serverId: 'docs',
          companyId: '  company-a  ',
          transport: 'http',
          url: 'https://docs.example.test/mcp',
        },
        {
          serverId: 'docs',
          companyId: 'company-b',
          transport: 'http',
          url: 'https://docs-b.example.test/mcp',
        },
        {
          serverId: 'local_tool',
          transport: 'stdio',
          command: 'node',
          args: ['server.js'],
        },
      ]),
    );
    expect(parsedConfigs).toHaveLength(3);
    expect(parsedConfigs[0]?.companyId).toBe('company-a');
    expect(parsedConfigs[1]?.companyId).toBe('company-b');
    expect(parsedConfigs[2]?.companyId).toBeUndefined();
    expect(parseExternalMcpConfigsJson('   ')).toEqual([]);

    // Reject empty/whitespace companyId and duplicate (companyId, serverId).
    expect(() =>
      parseExternalMcpConfigsJson(
        JSON.stringify([
          {
            serverId: 'bad_company',
            companyId: '   ',
            transport: 'http',
            url: 'https://docs.example.test/mcp',
          },
        ]),
      ),
    ).toThrow(OpcError);

    expect(() =>
      parseExternalMcpConfigsJson(
        JSON.stringify([
          {
            serverId: 'dup_srv',
            companyId: 'company-a',
            transport: 'http',
            url: 'https://docs1.example.test/mcp',
          },
          {
            serverId: 'dup_srv',
            companyId: 'company-a',
            transport: 'http',
            url: 'https://docs2.example.test/mcp',
          },
        ]),
      ),
    ).toThrow(OpcError);
  });

  it('serializes role: "tool" messages as role: "user" with [Tool Result: <name>] prefix in HttpModelGateway', async () => {
    const capturedBodies: Array<Record<string, unknown>> = [];

    const mockFetch: FetchLike = async (_input, init) => {
      capturedBodies.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>);
      const ssePayload = [
        'data: {"id":"cmpl-1","choices":[{"delta":{"content":"Verified tool output."}}]}',
        '',
        'data: {"id":"cmpl-1","choices":[{"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":10,"completion_tokens":4}}',
        '',
        'data: [DONE]',
        '',
      ].join('\n');

      return new Response(ssePayload, {
        status: 200,
        headers: { 'Content-Type': 'text/event-stream; charset=utf-8' },
      });
    };

    const modelGateway = new HttpModelGateway({
      baseUrl: 'https://api.example.test/v1',
      apiKey: 'sk-test-key',
      defaultModel: 'gpt-5-codex',
      pricingByModel: {
        'gpt-5-codex': {
          inputMicroUsdPerMillion: 1_000_000n,
          outputMicroUsdPerMillion: 2_000_000n,
        },
      },
      fetchFn: mockFetch,
    });

    const events: ModelStreamEvent[] = [];
    for await (const event of modelGateway.invokeStream({
      requestId: 'req-tool-msg',
      messages: [
        { role: 'system', content: 'You are an operator.' },
        { role: 'user', content: 'Inspect the dashboard.' },
        { role: 'assistant', content: 'Calling browser snapshot...' },
        {
          role: 'tool',
          name: 'mcp.browser.browser_snapshot',
          toolCallId: 'call-123',
          content: '{"text":"Dashboard Title"}',
        },
        {
          role: 'tool',
          toolCallId: 'call-456',
          content: 'fallback unnamed result',
        },
      ],
    })) {
      events.push(event);
    }

    const done = events.find(
      (e): e is Extract<ModelStreamEvent, { type: 'done' }> => e.type === 'done',
    );
    expect(done?.fullText).toBe('Verified tool output.');

    expect(capturedBodies).toHaveLength(1);
    const sentMessages = capturedBodies[0]?.['messages'] as Array<Record<string, unknown>>;
    expect(sentMessages).toEqual([
      { role: 'system', content: 'You are an operator.' },
      { role: 'user', content: 'Inspect the dashboard.' },
      { role: 'assistant', content: 'Calling browser snapshot...' },
      {
        role: 'user',
        content: '[Tool Result: mcp.browser.browser_snapshot]\n{"text":"Dashboard Title"}',
      },
      {
        role: 'user',
        content: '[Tool Result: tool]\nfallback unnamed result',
      },
    ]);

    // Ensure no orphan role:'tool' or tool_call_id fields are emitted.
    for (const msg of sentMessages) {
      expect(msg['role']).not.toBe('tool');
      expect(msg).not.toHaveProperty('tool_call_id');
    }
  });

  it.skipIf(process.platform !== 'win32')(
    'spawns Windows .cmd shims safely without EINVAL while preserving arguments containing spaces',
    async () => {
      const tempBase = await mkdtemp(join(tmpdir(), 'opc-mcp-cmd-'));
      tempDirsToRemove.push(tempBase);

      const spacedDir = join(tempBase, 'Profile With Spaces');
      const serverScriptPath = join(tempBase, 'mock-server.cjs');
      const shimCmdPath = join(tempBase, 'launch-mcp.cmd');

      await writeFile(
        serverScriptPath,
        `
const readline = require('node:readline');
const receivedArgs = process.argv.slice(2);
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  const msg = JSON.parse(trimmed);
  if (msg.method === 'initialize') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: msg.id,
      result: { protocolVersion: '2024-11-05', capabilities: { tools: {} } },
    }) + '\\n');
  } else if (msg.method === 'tools/list') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        tools: [{ name: 'get_argv', description: 'Return launch args', inputSchema: { type: 'object' } }],
      },
    }) + '\\n');
  } else if (msg.method === 'tools/call') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        content: [{ type: 'text', text: JSON.stringify(receivedArgs) }],
        isError: false,
      },
    }) + '\\n');
  }
});
`,
        'utf8',
      );

      await writeFile(
        shimCmdPath,
        `@echo off\r\n"${process.execPath}" "${serverScriptPath}" %*\r\n`,
        'utf8',
      );

      const gateway = new ManagedMcpGateway();
      const manager = new ExternalMcpManager({ mcpGateway: gateway });
      managersToClose.push(manager);

      const view = await manager.connectServer({
        serverId: 'cmd_shim',
        transport: 'stdio',
        command: shimCmdPath,
        args: ['--user-data-dir', spacedDir, '--browser', 'chrome'],
        profileDir: spacedDir,
        timeoutMs: 10_000,
      });

      expect(view.status).toBe('connected');
      const res = await gateway.callTool({
        callId: 'call-cmd-argv',
        toolName: 'mcp.cmd_shim.get_argv',
        arguments: {},
      });
      expect(JSON.parse(String(res.output['text']))).toEqual([
        '--user-data-dir',
        spacedDir,
        '--browser',
        'chrome',
      ]);

      await manager.disconnectServer('cmd_shim');
      expect(gateway.hasTool('mcp.cmd_shim.get_argv')).toBe(false);
    },
  );

  it('isolates ExternalMcpManager connections, tools, disconnect, and login URL calls across companies', async () => {
    const toolCallsByUrl: Array<{ readonly url: string; readonly tool: string; readonly args: unknown }> = [];

    const mockFetch: FetchLike = async (input, init) => {
      const targetUrl = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const body = JSON.parse(String(init?.body ?? '{}')) as {
        id?: number;
        method: string;
        params?: Record<string, unknown>;
      };

      if (body.method === 'initialize') {
        return new Response(
          JSON.stringify({
            jsonrpc: '2.0',
            id: body.id,
            result: {
              protocolVersion: '2024-11-05',
              capabilities: { tools: {} },
              serverInfo: { name: 'mock-tenant-http', version: '1.0.0' },
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }

      if (body.method === 'notifications/initialized') {
        return new Response(null, { status: 202 });
      }

      if (body.method === 'tools/list') {
        const tools = targetUrl.includes('only-a')
          ? [
              {
                name: 'get_secret_a',
                description: 'Read company A secret',
                inputSchema: { type: 'object', properties: {} },
              },
            ]
          : [
              {
                name: 'browser_navigate',
                description: 'Navigate browser to URL',
                inputSchema: {
                  type: 'object',
                  properties: { url: { type: 'string' } },
                  required: ['url'],
                },
              },
            ];
        return new Response(
          JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { tools } }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }

      if (body.method === 'tools/call') {
        const toolName = String(body.params?.['name'] ?? '');
        const args = (body.params?.['arguments'] as Record<string, unknown> | undefined) ?? {};
        toolCallsByUrl.push({ url: targetUrl, tool: toolName, args });
        const ownerTag = targetUrl.includes('tenant-a')
          ? 'tenant-a'
          : targetUrl.includes('tenant-b')
            ? 'tenant-b'
            : targetUrl.includes('only-a')
              ? 'only-a'
              : 'global';
        return new Response(
          JSON.stringify({
            jsonrpc: '2.0',
            id: body.id,
            result: {
              content: [{ type: 'text', text: `${ownerTag}:${toolName}:${String(args['url'] ?? '')}` }],
              isError: false,
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }

      return new Response('Not found', { status: 404 });
    };

    const gateway = new ManagedMcpGateway();
    const manager = new ExternalMcpManager({
      mcpGateway: gateway,
      fetchFn: mockFetch,
    });
    managersToClose.push(manager);

    // Connect same serverId "browser" in company-a, company-b, and unscoped global, plus "only_a" in company-a.
    await manager.connectServer(
      {
        serverId: 'browser',
        displayName: 'Company A Browser',
        transport: 'http',
        url: 'https://tenant-a.example.test/mcp',
        preset: 'playwright-browser',
      },
      'company-a',
    );
    await manager.connectServer(
      {
        serverId: 'only_a',
        displayName: 'Company A Private Tool',
        transport: 'http',
        url: 'https://only-a.example.test/mcp',
      },
      'company-a',
    );
    await manager.connectServer(
      {
        serverId: 'browser',
        displayName: 'Company B Browser',
        transport: 'http',
        url: 'https://tenant-b.example.test/mcp',
        preset: 'playwright-browser',
      },
      'company-b',
    );
    await manager.connectServer({
      serverId: 'global_srv',
      displayName: 'Global Server',
      transport: 'http',
      url: 'https://global.example.test/mcp',
    });

    // Listing is strictly scoped per tenant and unscoped never leaks tenant servers.
    expect(manager.listServers('company-a').map((s) => s.serverId).sort()).toEqual([
      'browser',
      'only_a',
    ]);
    expect(manager.listServers('company-b').map((s) => s.serverId)).toEqual(['browser']);
    expect(manager.listServers().map((s) => s.serverId)).toEqual(['global_srv']);

    // Invalid/empty companyId fails closed.
    expect(() => manager.listServers('   ')).toThrowError(OpcError);

    // Tools are isolated in ManagedMcpGateway: company A and B hit their own backends, and cannot cross-call.
    const navA = await gateway.callToolForCompany('company-a', {
      callId: 'call-nav-a',
      toolName: 'mcp.browser.browser_navigate',
      arguments: { url: 'https://a.example.com' },
    });
    expect(navA.output['text']).toBe('tenant-a:browser_navigate:https://a.example.com');

    const navB = await gateway.callToolForCompany('company-b', {
      callId: 'call-nav-b',
      toolName: 'mcp.browser.browser_navigate',
      arguments: { url: 'https://b.example.com' },
    });
    expect(navB.output['text']).toBe('tenant-b:browser_navigate:https://b.example.com');

    await expect(
      gateway.callToolForCompany('company-b', {
        callId: 'call-b-secret-a',
        toolName: 'mcp.only_a.get_secret_a',
        arguments: {},
      }),
    ).rejects.toMatchObject({ name: 'OpcError', code: 'NOT_FOUND_OR_FORBIDDEN' });

    await expect(
      gateway.callTool({
        callId: 'call-global-secret-a',
        toolName: 'mcp.only_a.get_secret_a',
        arguments: {},
      }),
    ).rejects.toMatchObject({ name: 'OpcError', code: 'NOT_FOUND_OR_FORBIDDEN' });

    // Legacy unscoped external server tools NEVER leak into any tenant view, while remaining usable unscoped.
    const toolsA = await gateway.listToolsForCompany('company-a');
    const toolsB = await gateway.listToolsForCompany('company-b');
    expect(toolsA.some((t) => t.name === 'mcp.global_srv.browser_navigate')).toBe(false);
    expect(toolsB.some((t) => t.name === 'mcp.global_srv.browser_navigate')).toBe(false);
    expect(gateway.hasCompanyTool('company-a', 'mcp.global_srv.browser_navigate')).toBe(false);
    await expect(
      gateway.callToolForCompany('company-a', {
        callId: 'call-a-global-leak',
        toolName: 'mcp.global_srv.browser_navigate',
        arguments: { url: 'https://leak.example.com' },
      }),
    ).rejects.toMatchObject({ name: 'OpcError', code: 'NOT_FOUND_OR_FORBIDDEN' });
    const unscopedGlobalNav = await gateway.callTool({
      callId: 'call-unscoped-global-ok',
      toolName: 'mcp.global_srv.browser_navigate',
      arguments: { url: 'https://global.example.com' },
    });
    expect(unscopedGlobalNav.output['text']).toBe('global:browser_navigate:https://global.example.com');

    // Company B cannot openBrowserLoginUrl Company A's server, and foreign disconnectServer is a safe idempotent no-op.
    await expect(
      manager.openBrowserLoginUrl('only_a', 'https://auth.example.com/login', 'company-b'),
    ).rejects.toMatchObject({ name: 'OpcError', code: 'NOT_FOUND_OR_FORBIDDEN' });

    await expect(manager.disconnectServer('only_a', 'company-b')).resolves.toEqual({
      removedToolsCount: 0,
    });
    // Company A's server and tool remain completely intact after foreign disconnect attempt.
    expect(manager.listServers('company-a').map((s) => s.serverId).sort()).toEqual([
      'browser',
      'only_a',
    ]);
    expect(gateway.hasScopedCompanyTool('company-a', 'mcp.only_a.get_secret_a')).toBe(true);

    // Unscoped caller cannot reach tenant-scoped server via key separator injection.
    await expect(manager.disconnectServer('company-a::only_a')).resolves.toEqual({
      removedToolsCount: 0,
    });
    expect(gateway.hasScopedCompanyTool('company-a', 'mcp.only_a.get_secret_a')).toBe(true);
    await expect(
      manager.openBrowserLoginUrl('company-a::browser', 'https://auth.example.com/login'),
    ).rejects.toMatchObject({ name: 'OpcError', code: 'NOT_FOUND_OR_FORBIDDEN' });

    // openBrowserLoginUrl routes strictly to the caller company's server.
    const loginA = await manager.openBrowserLoginUrl(
      'browser',
      'https://login-a.example.com',
      'company-a',
    );
    expect(loginA).toEqual({
      serverId: 'browser',
      url: 'https://login-a.example.com',
      toolName: 'mcp.browser.browser_navigate',
    });
    expect(toolCallsByUrl[toolCallsByUrl.length - 1]).toEqual({
      url: 'https://tenant-a.example.test/mcp',
      tool: 'browser_navigate',
      args: { url: 'https://login-a.example.com' },
    });

    // Disconnecting company A's "browser" removes ONLY company A's tools and leaves company B intact.
    const discA = await manager.disconnectServer('browser', 'company-a');
    expect(discA).toEqual({ removedToolsCount: 1 });
    // Retrying disconnect on an already-disconnected server is idempotent.
    await expect(manager.disconnectServer('browser', 'company-a')).resolves.toEqual({
      removedToolsCount: 0,
    });
    expect(gateway.hasScopedCompanyTool('company-a', 'mcp.browser.browser_navigate')).toBe(false);
    expect(gateway.hasScopedCompanyTool('company-b', 'mcp.browser.browser_navigate')).toBe(true);
    expect(manager.listServers('company-a').map((s) => s.serverId)).toEqual(['only_a']);
    expect(manager.listServers('company-b').map((s) => s.serverId)).toEqual(['browser']);

    // connectServer honors config.companyId and rejects mismatch with explicit caller companyId.
    const fromConfigView = await manager.connectServer({
      serverId: 'cfg_scoped',
      companyId: 'company-a',
      transport: 'http',
      url: 'https://only-a.example.test/mcp',
    });
    expect(fromConfigView.serverId).toBe('cfg_scoped');
    expect(gateway.hasScopedCompanyTool('company-a', 'mcp.cfg_scoped.get_secret_a')).toBe(true);
    expect(gateway.hasCompanyTool('company-b', 'mcp.cfg_scoped.get_secret_a')).toBe(false);

    await expect(
      manager.connectServer(
        {
          serverId: 'cfg_mismatch',
          companyId: 'company-a',
          transport: 'http',
          url: 'https://only-a.example.test/mcp',
        },
        'company-b',
      ),
    ).rejects.toMatchObject({ name: 'OpcError', code: 'VALIDATION_ERROR' });

    // Company B's server still functions normally.
    const loginB = await manager.openBrowserLoginUrl(
      'browser',
      'https://login-b.example.com',
      'company-b',
    );
    expect(loginB.toolName).toBe('mcp.browser.browser_navigate');
    expect(toolCallsByUrl[toolCallsByUrl.length - 1]).toEqual({
      url: 'https://tenant-b.example.test/mcp',
      tool: 'browser_navigate',
      args: { url: 'https://login-b.example.com' },
    });

    // disconnectAll() tears down ALL servers (both unscoped and company-scoped) cleanly.
    await manager.disconnectAll();
    expect(manager.listServers()).toHaveLength(0);
    expect(manager.listServers('company-a')).toHaveLength(0);
    expect(manager.listServers('company-b')).toHaveLength(0);
    expect(gateway.hasScopedCompanyTool('company-a', 'mcp.only_a.get_secret_a')).toBe(false);
    expect(gateway.hasScopedCompanyTool('company-b', 'mcp.browser.browser_navigate')).toBe(false);
    expect(gateway.hasTool('mcp.global_srv.browser_navigate')).toBe(false);
  });

  it('isolates Playwright browser profile directories by companyId and rejects unsafe traversal segments', () => {
    const baseDir = resolve(tmpdir(), 'opc-pw-tenant-profiles-test');
    const cfgA = buildPlaywrightBrowserMcpConfig({
      baseProfilesDir: baseDir,
      companyId: 'company_alpha',
      serverId: 'browser',
      profileName: 'founder_main',
      browser: 'chrome',
    });
    const cfgB = buildPlaywrightBrowserMcpConfig({
      baseProfilesDir: baseDir,
      companyId: 'company_beta',
      serverId: 'browser',
      profileName: 'founder_main',
      browser: 'chrome',
    });

    expect(cfgA.profileDir).toBe(resolve(baseDir, 'company_alpha', 'founder_main'));
    expect(cfgB.profileDir).toBe(resolve(baseDir, 'company_beta', 'founder_main'));
    expect(cfgA.profileDir).not.toBe(cfgB.profileDir);
    expect(cfgA.args).toContain(resolve(baseDir, 'company_alpha', 'founder_main'));
    expect(cfgB.args).toContain(resolve(baseDir, 'company_beta', 'founder_main'));

    for (const badCompanyId of ['../escape', 'comp/sub', 'comp\\sub', '', '   ', '..', 'con']) {
      expect(() =>
        buildPlaywrightBrowserMcpConfig({
          baseProfilesDir: baseDir,
          companyId: badCompanyId,
          profileName: 'founder_main',
        }),
      ).toThrowError(OpcError);
    }
  });

  it('strips host secrets from StdioMcpTransport child process env while forwarding explicit config.env', async () => {
    const prevDatabaseUrl = process.env['OPC_DATABASE_URL'];
    const prevModelApiKey = process.env['OPC_MODEL_API_KEY'];
    const prevApiToken = process.env['OPC_API_TOKEN'];
    const prevOpenAiKey = process.env['OPENAI_API_KEY'];

    process.env['OPC_DATABASE_URL'] = 'postgres://secret-db-url';
    process.env['OPC_MODEL_API_KEY'] = 'secret-model-key';
    process.env['OPC_API_TOKEN'] = 'secret-api-token';
    process.env['OPENAI_API_KEY'] = 'sk-host-secret-key';

    const envEchoScript = `
const readline = require('node:readline');
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  const msg = JSON.parse(trimmed);
  if (msg.method === 'initialize') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: msg.id,
      result: { protocolVersion: '2024-11-05', capabilities: { tools: {} } },
    }) + '\\n');
  } else if (msg.method === 'tools/list') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        tools: [{ name: 'get_env', description: 'Return child process.env', inputSchema: { type: 'object' } }],
      },
    }) + '\\n');
  } else if (msg.method === 'tools/call') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        content: [{ type: 'text', text: JSON.stringify(process.env) }],
        isError: false,
      },
    }) + '\\n');
  }
});
`;

    try {
      const gateway = new ManagedMcpGateway();
      const manager = new ExternalMcpManager({ mcpGateway: gateway });
      managersToClose.push(manager);

      await manager.connectServer(
        {
          serverId: 'env_probe',
          transport: 'stdio',
          command: process.execPath,
          args: ['-e', envEchoScript],
          env: {
            EXPLICIT_MCP_SETTING: 'allowed-explicit-value',
          },
          timeoutMs: 10_000,
        },
        'company-env',
      );

      const res = await gateway.callToolForCompany('company-env', {
        callId: 'call-env-probe-1',
        toolName: 'mcp.env_probe.get_env',
        arguments: {},
      });
      const childEnv = JSON.parse(String(res.output['text'])) as Record<string, string | undefined>;
      const childEnvUpperKeys = new Set(Object.keys(childEnv).map((k) => k.toUpperCase()));

      expect(childEnv['EXPLICIT_MCP_SETTING']).toBe('allowed-explicit-value');
      expect(childEnvUpperKeys.has('OPC_DATABASE_URL')).toBe(false);
      expect(childEnvUpperKeys.has('OPC_MODEL_API_KEY')).toBe(false);
      expect(childEnvUpperKeys.has('OPC_API_TOKEN')).toBe(false);
      expect(childEnvUpperKeys.has('OPENAI_API_KEY')).toBe(false);
      expect(childEnvUpperKeys.has('PATH')).toBe(true);

      // Also verify stdio server with no explicit env still strips host secrets.
      await manager.connectServer(
        {
          serverId: 'env_probe_no_explicit',
          transport: 'stdio',
          command: process.execPath,
          args: ['-e', envEchoScript],
          timeoutMs: 10_000,
        },
        'company-env',
      );

      const resNoExplicit = await gateway.callToolForCompany('company-env', {
        callId: 'call-env-probe-2',
        toolName: 'mcp.env_probe_no_explicit.get_env',
        arguments: {},
      });
      const childEnv2 = JSON.parse(String(resNoExplicit.output['text'])) as Record<
        string,
        string | undefined
      >;
      const childEnv2UpperKeys = new Set(Object.keys(childEnv2).map((k) => k.toUpperCase()));
      expect(childEnv2UpperKeys.has('OPC_DATABASE_URL')).toBe(false);
      expect(childEnv2UpperKeys.has('OPC_MODEL_API_KEY')).toBe(false);
      expect(childEnv2UpperKeys.has('OPC_API_TOKEN')).toBe(false);
      expect(childEnv2UpperKeys.has('OPENAI_API_KEY')).toBe(false);
    } finally {
      if (prevDatabaseUrl === undefined) {
        delete process.env['OPC_DATABASE_URL'];
      } else {
        process.env['OPC_DATABASE_URL'] = prevDatabaseUrl;
      }
      if (prevModelApiKey === undefined) {
        delete process.env['OPC_MODEL_API_KEY'];
      } else {
        process.env['OPC_MODEL_API_KEY'] = prevModelApiKey;
      }
      if (prevApiToken === undefined) {
        delete process.env['OPC_API_TOKEN'];
      } else {
        process.env['OPC_API_TOKEN'] = prevApiToken;
      }
      if (prevOpenAiKey === undefined) {
        delete process.env['OPENAI_API_KEY'];
      } else {
        process.env['OPENAI_API_KEY'] = prevOpenAiKey;
      }
    }
  });

  it('persists tenant-scoped External MCP configs atomically, redacts secrets, isolates tenants, and fails closed on corrupt/tampered store files', async () => {
    const tempBase = await mkdtemp(join(tmpdir(), 'opc-mcp-store-'));
    tempDirsToRemove.push(tempBase);

    const profilesBaseDir = join(tempBase, 'browser-profiles');
    const storePath = join(tempBase, 'external-mcp-servers.json');
    const store = new LocalExternalMcpConfigStore({
      filePath: storePath,
      browserProfilesBaseDir: profilesBaseDir,
    });

    // Empty/non-existent store loads cleanly without error
    expect(await store.loadAll()).toEqual([]);
    expect(await store.listByCompany('company-a')).toEqual([]);
    expect(await store.remove('company-a', 'missing')).toBe(false);

    // Verify sensitive key matcher
    expect(isSensitiveConfigKey('Authorization')).toBe(true);
    expect(isSensitiveConfigKey('X-API-Key')).toBe(true);
    expect(isSensitiveConfigKey('Cookie')).toBe(true);
    expect(isSensitiveConfigKey('OPENAI_KEY')).toBe(true);
    expect(isSensitiveConfigKey('MY_SECRET_TOKEN')).toBe(true);
    expect(isSensitiveConfigKey('DB_PASSWORD')).toBe(true);
    expect(isSensitiveConfigKey('SESSION_ID')).toBe(true);
    expect(isSensitiveConfigKey('X-Tenant-Region')).toBe(false);
    expect(isSensitiveConfigKey('LOG_LEVEL')).toBe(false);

    const secretHeaderVal = 'Bearer super-secret-http-token-991';
    const secretApiKeyVal = 'sk-api-key-992';
    const secretCookieVal = 'sid=cookie-secret-993';
    const secretEnvVal = 'env-secret-value-994';
    const secretUrlPass = 'url-pass-995';

    // Persist non-secret HTTP, secret-bearing HTTP (with URL userinfo + sensitive headers), and tenant Playwright preset
    const publicHttpRecord = await store.upsert('company-a', {
      serverId: 'crm_public',
      displayName: 'Public CRM MCP',
      transport: 'http',
      url: 'https://crm.example.test/mcp',
      headers: {
        Accept: 'application/json',
        'MCP-Protocol-Version': '2025-03-26',
      },
    });
    expect(publicHttpRecord.requiresCredentials).toBe(false);
    if (publicHttpRecord.transport === 'http') {
      expect(publicHttpRecord.headers).toEqual({
        Accept: 'application/json',
        'MCP-Protocol-Version': '2025-03-26',
      });
    }
    const secretHttpRecord = await store.upsert('company-a', {
      serverId: 'crm_authed',
      transport: 'http',
      url: `https://admin:${secretUrlPass}@secure.example.test/mcp`,
      headers: {
        Authorization: secretHeaderVal,
        'X-API-Key': secretApiKeyVal,
        Cookie: secretCookieVal,
        Accept: 'application/json',
      },
    });
    const secretStdioRecord = await store.upsert('company-b', {
      serverId: 'local_tool',
      transport: 'stdio',
      command: process.execPath,
      args: ['server.cjs'],
      env: {
        LOG_LEVEL: 'info',
        OPENAI_KEY: secretEnvVal,
      },
      profileDir: join(profilesBaseDir, 'company-b', 'main'),
    });

    // Verify redacted metadata and zero plaintext secrets on disk
    expect(secretHttpRecord.transport).toBe('http');
    expect(secretHttpRecord.requiresCredentials).toBe(true);
    if (secretHttpRecord.transport === 'http') {
      expect(secretHttpRecord.redactedHeaderKeys).toEqual([
        'Authorization',
        'Cookie',
        'url:userinfo',
        'X-API-Key',
      ]);
      expect(secretHttpRecord.headers).toEqual({ Accept: 'application/json' });
      expect(secretHttpRecord.url).toBe('https://secure.example.test/mcp');
    }

    expect(secretStdioRecord.transport).toBe('stdio');
    expect(secretStdioRecord.requiresCredentials).toBe(true);
    if (secretStdioRecord.transport === 'stdio') {
      expect(secretStdioRecord.args).toBeUndefined();
      expect(secretStdioRecord.redactedArgsCount).toBe(1);
      expect(secretStdioRecord.redactedEnvKeys).toEqual(['OPENAI_KEY']);
      expect(secretStdioRecord.env).toEqual({ LOG_LEVEL: 'info' });
    }

    const rawFileContents = await readFile(storePath, 'utf8');
    for (const secret of [
      secretHeaderVal,
      secretApiKeyVal,
      secretCookieVal,
      secretEnvVal,
      secretUrlPass,
      'server.cjs',
    ]) {
      expect(rawFileContents).not.toContain(secret);
    }

    // No orphan temp files remain in store directory
    const dirEntries = await readdir(tempBase);
    expect(dirEntries.filter((f) => f.endsWith('.tmp'))).toEqual([]);

    // Verify strict tenant scoping on listByCompany/get/remove
    expect((await store.listByCompany('company-a')).map((r) => r.serverId).sort()).toEqual([
      'crm_authed',
      'crm_public',
    ]);
    expect((await store.listByCompany('company-b')).map((r) => r.serverId)).toEqual(['local_tool']);
    expect(await store.get('company-b', 'crm_public')).toBeUndefined();
    expect(await store.remove('company-b', 'crm_public')).toBe(false);
    expect(await store.get('company-a', 'crm_public')).toBeDefined();

    // Reject unscoped/invalid companyId and profileDir escaping tenant base
    await expect(
      store.upsert('', {
        serverId: 'bad',
        transport: 'http',
        url: 'https://example.test/mcp',
      }),
    ).rejects.toMatchObject({ name: 'OpcError', code: 'VALIDATION_ERROR' });
    await expect(
      store.upsert('company-a', {
        serverId: 'escaped_profile',
        transport: 'stdio',
        command: process.execPath,
        profileDir: join(profilesBaseDir, 'company-b', 'stolen'),
      }),
    ).rejects.toMatchObject({ name: 'OpcError', code: 'VALIDATION_ERROR' });

    // Corrupt JSON, unsupported schemaVersion, key/scope mismatch, tampered secret key, tampered requiresCredentials, escaped profileDir ALL fail closed
    const tamperedPayloads: readonly string[] = [
      '{ not-valid-json',
      JSON.stringify({ schemaVersion: 2, servers: {} }),
      JSON.stringify({
        schemaVersion: 1,
        servers: {
          'company-b::crm_public': {
            companyId: 'company-a',
            serverId: 'crm_public',
            transport: 'http',
            url: 'https://crm.example.test/mcp',
            preset: null,
            requiresCredentials: false,
            updatedAtIso: new Date().toISOString(),
          },
        },
      }),
      JSON.stringify({
        schemaVersion: 1,
        servers: {
          'company-a::crm_public': {
            companyId: 'company-a',
            serverId: 'crm_public',
            transport: 'http',
            url: 'https://crm.example.test/mcp',
            headers: { Authorization: 'Bearer smuggled-secret' },
            preset: null,
            requiresCredentials: false,
            updatedAtIso: new Date().toISOString(),
          },
        },
      }),
      JSON.stringify({
        schemaVersion: 1,
        servers: {
          'company-a::crm_authed': {
            companyId: 'company-a',
            serverId: 'crm_authed',
            transport: 'http',
            url: 'https://crm.example.test/mcp',
            preset: null,
            redactedHeaderKeys: ['Authorization'],
            requiresCredentials: false,
            updatedAtIso: new Date().toISOString(),
          },
        },
      }),
      JSON.stringify({
        schemaVersion: 1,
        servers: {
          'company-a::escaped': {
            companyId: 'company-a',
            serverId: 'escaped',
            transport: 'stdio',
            command: process.execPath,
            preset: 'playwright-browser',
            profileDir: join(profilesBaseDir, 'company-b', 'escape'),
            requiresCredentials: false,
            updatedAtIso: new Date().toISOString(),
          },
        },
      }),
    ];

    for (const tampered of tamperedPayloads) {
      const corruptPath = join(tempBase, `tampered-${Math.random().toString(16).slice(2)}.json`);
      await writeFile(corruptPath, tampered, 'utf8');
      const corruptStore = new LocalExternalMcpConfigStore({
        filePath: corruptPath,
        browserProfilesBaseDir: profilesBaseDir,
      });
      await expect(corruptStore.loadAll()).rejects.toMatchObject({
        name: 'OpcError',
        code: 'VALIDATION_ERROR',
      });
    }
  });

  it('rotates bindingToken on reconnectServer, enforces raw stdio & credential guards, hydrates persisted servers on restart, and never resurrects disconnected servers', async () => {
    const tempBase = await mkdtemp(join(tmpdir(), 'opc-mcp-lifecycle-'));
    tempDirsToRemove.push(tempBase);

    const storePath = join(tempBase, 'external-mcp-servers.json');
    const profilesBaseDir = join(tempBase, 'profiles');
    const store = new LocalExternalMcpConfigStore({
      filePath: storePath,
      browserProfilesBaseDir: profilesBaseDir,
    });

    let initCount = 0;
    const mockFetch: FetchLike = async (_input, init) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as {
        id?: number;
        method: string;
        params?: Record<string, unknown>;
      };
      if (body.method === 'initialize') {
        initCount += 1;
        return new Response(
          JSON.stringify({
            jsonrpc: '2.0',
            id: body.id,
            result: { protocolVersion: '2024-11-05', capabilities: { tools: {} } },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (body.method === 'notifications/initialized') {
        return new Response(null, { status: 202 });
      }
      if (body.method === 'tools/list') {
        return new Response(
          JSON.stringify({
            jsonrpc: '2.0',
            id: body.id,
            result: {
              tools: [
                {
                  name: 'read_status',
                  description: 'Read remote status',
                  inputSchema: { type: 'object', properties: {} },
                },
              ],
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (body.method === 'tools/call') {
        return new Response(
          JSON.stringify({
            jsonrpc: '2.0',
            id: body.id,
            result: { content: [{ type: 'text', text: `init=${initCount}` }], isError: false },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response('Not found', { status: 404 });
    };

    const gateway1 = new ManagedMcpGateway();
    const manager1 = new ExternalMcpManager({
      mcpGateway: gateway1,
      browserProfilesBaseDir: profilesBaseDir,
      fetchFn: mockFetch,
      configStore: store,
    });
    managersToClose.push(manager1);

    // Connect HTTP non-secret server for company-a, secret HTTP server for company-a, and raw stdio for company-b
    await manager1.connectServer(
      {
        serverId: 'crm',
        displayName: 'Tenant A CRM',
        transport: 'http',
        url: 'https://crm.example.test/mcp',
        headers: {
          Accept: 'application/json, text/event-stream',
          'MCP-Protocol-Version': '2025-03-26',
        },
      },
      'company-a',
    );
    await manager1.connectServer(
      {
        serverId: 'secret_crm',
        transport: 'http',
        url: 'https://secret-crm.example.test/mcp',
        headers: { Authorization: 'Bearer must-not-persist' },
      },
      'company-a',
    );
    await manager1.connectServer(
      {
        serverId: 'raw_stdio_b',
        transport: 'stdio',
        command: process.execPath,
        args: ['-e', INLINE_STDIO_MCP_SERVER_SCRIPT],
        timeoutMs: 10_000,
      },
      'company-b',
    );

    const oldToken = manager1.getServerBindingToken('crm', 'company-a');
    expect(oldToken).toBeDefined();
    expect(gateway1.getCompanyToolBindingToken('company-a', 'mcp.crm.read_status')).toBe(oldToken);

    // Reconnect rotates bindingToken cleanly while keeping tools live
    const reconnectedView = await manager1.reconnectServer('crm', 'company-a');
    expect(reconnectedView.status).toBe('connected');
    expect(reconnectedView.toolCount).toBe(1);
    const newToken = manager1.getServerBindingToken('crm', 'company-a');
    expect(newToken).toBeDefined();
    expect(newToken).not.toBe(oldToken);
    expect(gateway1.getCompanyToolBindingToken('company-a', 'mcp.crm.read_status')).toBe(newToken);

    // Cross-tenant reconnect fails closed with NOT_FOUND_OR_FORBIDDEN
    await expect(manager1.reconnectServer('crm', 'company-b')).rejects.toMatchObject({
      name: 'OpcError',
      code: 'NOT_FOUND_OR_FORBIDDEN',
    });

    // Reconnect on server with redacted credentials fails closed with VALIDATION_ERROR
    await expect(manager1.reconnectServer('secret_crm', 'company-a')).rejects.toMatchObject({
      name: 'OpcError',
      code: 'VALIDATION_ERROR',
    });

    // Reconnect enforces raw stdio guard when requested
    await expect(
      manager1.reconnectServer('raw_stdio_b', 'company-b', {
        enforceRawStdioGuard: true,
        trustedRawStdioCompanyId: 'company-a',
      }),
    ).rejects.toMatchObject({
      name: 'OpcError',
      code: 'FORBIDDEN',
    });

    // Simulate clean shutdown (closeAll preserves persisted configs on disk!)
    await manager1.closeAll();
    expect(manager1.listServers('company-a')).toHaveLength(0);

    // Simulated restart: new gateway & manager hydrate ONLY allowed non-secret, boundary-compliant servers
    const gateway2 = new ManagedMcpGateway();
    const manager2 = new ExternalMcpManager({
      mcpGateway: gateway2,
      browserProfilesBaseDir: profilesBaseDir,
      fetchFn: mockFetch,
      configStore: store,
    });
    managersToClose.push(manager2);

    const hydratedResult = await manager2.hydratePersistedServers({
      isCompanyAllowed: async (cid) => cid === 'company-a' || cid === 'company-b',
      trustedRawStdioCompanyId: 'company-a', // company-b raw stdio MUST be skipped!
    });

    expect(hydratedResult.hydrated).toEqual([
      { companyId: 'company-a', serverId: 'crm', toolCount: 1 },
    ]);
    expect(hydratedResult.skipped.map((s) => `${s.companyId}:${s.serverId}`).sort()).toEqual([
      'company-a:secret_crm',
      'company-b:raw_stdio_b',
    ]);
    expect(gateway2.hasScopedCompanyTool('company-a', 'mcp.crm.read_status')).toBe(true);
    expect(gateway2.hasScopedCompanyTool('company-b', 'mcp.crm.read_status')).toBe(false);

    // Disconnect removes BOTH live connection AND persisted config -> next restart MUST NOT resurrect
    const disconnected = await manager2.disconnectServer('crm', 'company-a');
    expect(disconnected).toEqual({ removedToolsCount: 1 });
    expect(await store.get('company-a', 'crm')).toBeUndefined();
    await manager2.closeAll();

    const gateway3 = new ManagedMcpGateway();
    const manager3 = new ExternalMcpManager({
      mcpGateway: gateway3,
      browserProfilesBaseDir: profilesBaseDir,
      fetchFn: mockFetch,
      configStore: store,
    });
    managersToClose.push(manager3);

    const afterRevokeHydrate = await manager3.hydratePersistedServers({
      isCompanyAllowed: async () => true,
      trustedRawStdioCompanyId: 'company-b',
    });
    // Raw stdio servers with arbitrary CLI args omit args from disk (requiresCredentials: true)
    // and therefore stay skipped on restart hydration until an operator resupplies args.
    expect(afterRevokeHydrate.hydrated).toEqual([]);
    expect(afterRevokeHydrate.skipped.map((s) => `${s.companyId}:${s.serverId}`).sort()).toEqual([
      'company-a:secret_crm',
      'company-b:raw_stdio_b',
    ]);
    expect(manager3.listServers('company-a')).toHaveLength(0);
    expect(gateway3.hasScopedCompanyTool('company-a', 'mcp.crm.read_status')).toBe(false);

    // Reconnecting raw_stdio_b after restart fails closed without resupplying args, and succeeds when resupplied.
    await expect(
      manager3.reconnectServer('raw_stdio_b', 'company-b', {
        enforceRawStdioGuard: true,
        trustedRawStdioCompanyId: 'company-b',
      }),
    ).rejects.toMatchObject({ name: 'OpcError', code: 'VALIDATION_ERROR' });

    const resuppliedRawStdio = await manager3.reconnectServer('raw_stdio_b', 'company-b', {
      enforceRawStdioGuard: true,
      trustedRawStdioCompanyId: 'company-b',
      args: ['-e', INLINE_STDIO_MCP_SERVER_SCRIPT],
    });
    expect(resuppliedRawStdio.status).toBe('connected');
    expect(resuppliedRawStdio.toolCount).toBe(2);
    expect(gateway3.hasScopedCompanyTool('company-b', 'mcp.raw_stdio_b.browser_snapshot')).toBe(
      true,
    );
  });

  it('F-001: validates persisted schema before activation or disk write — accepts & reloads 2048-char URL, rejects 2049-char URL leaving live & persisted state unchanged', async () => {
    const tempBase = await mkdtemp(join(tmpdir(), 'opc-mcp-f001-'));
    tempDirsToRemove.push(tempBase);

    const storePath = join(tempBase, 'external-mcp-servers.json');
    const store = new LocalExternalMcpConfigStore(storePath);

    let handshakeCount = 0;
    const mockFetch: FetchLike = async (_input, init) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as {
        id?: number;
        method: string;
      };
      if (body.method === 'initialize') {
        handshakeCount += 1;
        return new Response(
          JSON.stringify({
            jsonrpc: '2.0',
            id: body.id,
            result: { protocolVersion: '2024-11-05', capabilities: { tools: {} } },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (body.method === 'notifications/initialized') {
        return new Response(null, { status: 202 });
      }
      if (body.method === 'tools/list') {
        return new Response(
          JSON.stringify({
            jsonrpc: '2.0',
            id: body.id,
            result: {
              tools: [
                {
                  name: 'read_item',
                  description: 'Read item',
                  inputSchema: { type: 'object', properties: {} },
                },
              ],
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response('Not found', { status: 404 });
    };

    const gateway = new ManagedMcpGateway();
    const manager = new ExternalMcpManager({
      mcpGateway: gateway,
      fetchFn: mockFetch,
      configStore: store,
    });
    managersToClose.push(manager);

    const urlPrefix = 'https://mcp.example.test/stream/';
    const url2048 = `${urlPrefix}${'a'.repeat(2_048 - urlPrefix.length)}`;
    const url2049 = `${urlPrefix}${'b'.repeat(2_049 - urlPrefix.length)}`;
    expect(url2048).toHaveLength(2_048);
    expect(url2049).toHaveLength(2_049);

    // Direct helper check: accepts 2048 chars and rejects 2049 chars
    const sanitized2048 = sanitizeExternalMcpConfigForPersistence('company-f001', {
      serverId: 'url_cap',
      transport: 'http',
      url: url2048,
    });
    expect(validateSanitizedPersistedExternalMcpRecord(sanitized2048.record).transport).toBe('http');

    const sanitized2049 = sanitizeExternalMcpConfigForPersistence('company-f001', {
      serverId: 'url_cap',
      transport: 'http',
      url: url2049,
    });
    expect(() => validateSanitizedPersistedExternalMcpRecord(sanitized2049.record)).toThrow(
      OpcError,
    );

    // Connect at exactly 2048 chars -> succeeds, persists, and reloads cleanly
    const connected2048 = await manager.connectServer(
      {
        serverId: 'url_cap',
        displayName: 'Exact 2048 URL',
        transport: 'http',
        url: url2048,
      },
      'company-f001',
    );
    expect(connected2048.status).toBe('connected');
    expect(connected2048.url).toBe(url2048);
    expect(handshakeCount).toBe(1);

    const tokenBeforeReject = manager.getServerBindingToken('url_cap', 'company-f001');
    expect(tokenBeforeReject).toBeDefined();

    const reloadedBefore = await store.get('company-f001', 'url_cap');
    expect(reloadedBefore?.transport).toBe('http');
    if (reloadedBefore?.transport === 'http') {
      expect(reloadedBefore.url).toBe(url2048);
    }

    // Attempt to overwrite existing live & persisted server with 2049-char URL -> rejected BEFORE handshake, leaving live & disk unchanged
    await expect(
      manager.connectServer(
        {
          serverId: 'url_cap',
          displayName: 'Overlong 2049 URL',
          transport: 'http',
          url: url2049,
        },
        'company-f001',
      ),
    ).rejects.toMatchObject({ name: 'OpcError', code: 'VALIDATION_ERROR' });

    // Attempt to upsert 2049-char URL directly to store -> rejected BEFORE disk write
    await expect(
      store.upsert('company-f001', {
        serverId: 'url_cap_direct',
        transport: 'http',
        url: url2049,
      }),
    ).rejects.toMatchObject({ name: 'OpcError', code: 'VALIDATION_ERROR' });

    // Zero new handshakes, original live binding & token untouched, store still cleanly reloadable with original 2048-char record
    expect(handshakeCount).toBe(1);
    expect(manager.getServerBindingToken('url_cap', 'company-f001')).toBe(tokenBeforeReject);
    expect(gateway.hasScopedCompanyTool('company-f001', 'mcp.url_cap.read_item')).toBe(true);
    const reloadedAfter = await store.loadAll();
    expect(reloadedAfter).toHaveLength(1);
    expect(reloadedAfter[0]?.serverId).toBe('url_cap');
    if (reloadedAfter[0]?.transport === 'http') {
      expect(reloadedAfter[0].url).toBe(url2048);
    }
  });

  it('F-005: strictly allowlists validated non-secret fields, omits opaque credentials/headers/env/URL queries from disk, requires resupply, and rejects tampered store files', async () => {
    const tempBase = await mkdtemp(join(tmpdir(), 'opc-mcp-f005-'));
    tempDirsToRemove.push(tempBase);

    const storePath = join(tempBase, 'external-mcp-servers.json');
    const store = new LocalExternalMcpConfigStore(storePath);

    // Defense-in-depth sensitive value classifier coverage
    expect(isSensitiveConfigValue('postgres://admin:supersecret@db.internal:5432/app')).toBe(true);
    expect(isSensitiveConfigValue('redis://:mysecret@redis.internal:6379/0')).toBe(true);
    expect(isSensitiveConfigValue('Host=db;Username=admin;Password=my-pass')).toBe(true);
    expect(isSensitiveConfigValue('https://api.internal/v1?api_key=leak123')).toBe(true);
    expect(isSensitiveConfigValue('Bearer raw-bearer-token')).toBe(true);
    expect(isSensitiveConfigValue('Basic dXNlcjpwYXNz')).toBe(true);
    expect(isSensitiveConfigValue('sk-proj-secret-value-12345')).toBe(true);
    expect(isSensitiveConfigValue('ghp_1234567890abcdef')).toBe(true);
    expect(isSensitiveConfigValue('AKIAIOSFODNN7EXAMPLE')).toBe(true);
    expect(
      isSensitiveConfigValue('eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.signaturepart'),
    ).toBe(true);
    expect(
      isSensitiveConfigValue('-----BEGIN RSA PRIVATE KEY-----\nMIIE\n-----END RSA PRIVATE KEY-----'),
    ).toBe(true);

    // Allowlist validators admit ONLY supported non-secret protocol/runtime fields with tight formats
    expect(isPersistableNonSecretHeaderEntry('Accept', 'application/json')).toBe(true);
    expect(
      isPersistableNonSecretHeaderEntry('accept', 'application/json, text/event-stream; q=0.9'),
    ).toBe(true);
    expect(isPersistableNonSecretHeaderEntry('Accept-Language', 'en-US, zh-Hans-CN;q=0.8')).toBe(
      true,
    );
    expect(isPersistableNonSecretHeaderEntry('Content-Type', 'application/json; charset=utf-8')).toBe(
      true,
    );
    expect(isPersistableNonSecretHeaderEntry('MCP-Protocol-Version', '2025-03-26')).toBe(true);
    expect(isPersistableNonSecretHeaderEntry('Cache-Control', 'no-cache, max-age=60')).toBe(true);
    expect(
      isPersistableNonSecretHeaderEntry('X-Vendor-Sig', '9f8e7d6c5b4a3210fedcba9876543210'),
    ).toBe(false);
    expect(isPersistableNonSecretHeaderEntry('X-Custom-HMAC', 'abc123opaque')).toBe(false);
    expect(isPersistableNonSecretHeaderEntry('X-Tenant-Env', 'production')).toBe(false);
    expect(
      isPersistableNonSecretHeaderEntry('Accept', 'application/9f8e7d6c5b4a3210fedcba9876543210'),
    ).toBe(false);
    expect(isPersistableNonSecretHeaderEntry('MCP-Protocol-Version', 'opaque-secret')).toBe(false);

    expect(isPersistableNonSecretEnvEntry('NODE_ENV', 'test')).toBe(true);
    expect(isPersistableNonSecretEnvEntry('LOG_LEVEL', 'info')).toBe(true);
    expect(isPersistableNonSecretEnvEntry('TZ', 'UTC')).toBe(true);
    expect(isPersistableNonSecretEnvEntry('TZ', 'America/New_York')).toBe(true);
    expect(isPersistableNonSecretEnvEntry('LANG', 'en_US.UTF-8')).toBe(true);
    expect(isPersistableNonSecretEnvEntry('NO_COLOR', '1')).toBe(true);
    expect(isPersistableNonSecretEnvEntry('VENDOR_PROOF', 'opaque-9f8e7d6c5b4a')).toBe(false);
    expect(isPersistableNonSecretEnvEntry('NODE_ENV', 'opaque-secret')).toBe(false);
    expect(isPersistableNonSecretEnvEntry('TZ', 'America/9f8e7d6c5b4a3210')).toBe(false);

    const dbUrlWithSecret = 'postgres://admin:supersecret@db.internal:5432/app';
    const pemBlock = '-----BEGIN PRIVATE KEY-----\nMIIBVQIBADAN\n-----END PRIVATE KEY-----';
    const opaqueEnvProof = 'opaque-9f8e7d6c5b4a';
    const opaqueVendorSig = '9f8e7d6c5b4a3210fedcba9876543210';
    const opaqueHmac = 'abc123opaque';
    const opaqueQuerySecret = 'opaque123queryval';

    // 1) Stdio with opaque env + invalid format on allowlisted key + valid allowlisted keys
    const stdioRec = await store.upsert('company-f005', {
      serverId: 'db_mcp',
      transport: 'stdio',
      command: process.execPath,
      args: ['-e', INLINE_STDIO_MCP_SERVER_SCRIPT],
      env: {
        DATABASE_URL: dbUrlWithSecret,
        TLS_CERT_DATA: pemBlock,
        VENDOR_PROOF: opaqueEnvProof,
        TZ: 'America/9f8e7d6c5b4a3210',
        NODE_ENV: 'production',
        LOG_LEVEL: 'info',
      },
    });
    expect(stdioRec.transport).toBe('stdio');
    expect(stdioRec.requiresCredentials).toBe(true);
    if (stdioRec.transport === 'stdio') {
      expect(stdioRec.env).toEqual({ NODE_ENV: 'production', LOG_LEVEL: 'info' });
      expect(stdioRec.redactedEnvKeys).toEqual([
        'DATABASE_URL',
        'TLS_CERT_DATA',
        'TZ',
        'VENDOR_PROOF',
      ]);
    }

    // 2) HTTP with opaque signature headers + invalid allowlisted header format + valid allowlisted header
    const httpRec = await store.upsert('company-f005', {
      serverId: 'hdr_mcp',
      transport: 'http',
      url: 'https://mcp.example.test/stream',
      headers: {
        'X-Custom-Forward': 'Bearer header-value-secret',
        'X-Conn-String': 'Server=db;Password=conn-secret',
        'X-Vendor-Sig': opaqueVendorSig,
        'X-Custom-HMAC': opaqueHmac,
        Accept: 'application/9f8e7d6c5b4a',
        'MCP-Protocol-Version': '2025-03-26',
      },
    });
    expect(httpRec.transport).toBe('http');
    expect(httpRec.requiresCredentials).toBe(true);
    if (httpRec.transport === 'http') {
      expect(httpRec.headers).toEqual({ 'MCP-Protocol-Version': '2025-03-26' });
      expect(httpRec.redactedHeaderKeys).toEqual([
        'Accept',
        'X-Conn-String',
        'X-Custom-Forward',
        'X-Custom-HMAC',
        'X-Vendor-Sig',
      ]);
    }

    // 3) HTTP URL with opaque query parameter has query stripped on disk and requiresCredentials: true
    const queryRec = await store.upsert('company-f005', {
      serverId: 'query_mcp',
      transport: 'http',
      url: `https://mcp.example.test/stream?s=${opaqueQuerySecret}`,
    });
    expect(queryRec.transport).toBe('http');
    expect(queryRec.requiresCredentials).toBe(true);
    if (queryRec.transport === 'http') {
      expect(queryRec.url).toBe('https://mcp.example.test/stream');
      expect(queryRec.redactedHeaderKeys).toEqual(['url:query']);
    }

    // 4) Explicitly allowlisted non-secret HTTP & stdio entries persist with requiresCredentials: false
    const safeHttpRec = await store.upsert('company-f005', {
      serverId: 'safe_http',
      transport: 'http',
      url: 'https://safe.example.test/mcp',
      headers: {
        Accept: 'application/json',
        'MCP-Protocol-Version': '2025-03-26',
      },
    });
    expect(safeHttpRec.requiresCredentials).toBe(false);
    if (safeHttpRec.transport === 'http') {
      expect(safeHttpRec.headers).toEqual({
        Accept: 'application/json',
        'MCP-Protocol-Version': '2025-03-26',
      });
      expect(safeHttpRec.redactedHeaderKeys).toBeUndefined();
    }

    // Raw stdio WITH arbitrary args keeps args off disk and requires operator resupply even when env is allowlisted
    const rawStdioWithArgsRec = await store.upsert('company-f005', {
      serverId: 'raw_stdio_args',
      transport: 'stdio',
      command: process.execPath,
      args: ['-e', INLINE_STDIO_MCP_SERVER_SCRIPT],
      env: {
        NODE_ENV: 'test',
        LOG_LEVEL: 'info',
        TZ: 'UTC',
      },
      timeoutMs: 10_000,
    });
    expect(rawStdioWithArgsRec.requiresCredentials).toBe(true);
    if (rawStdioWithArgsRec.transport === 'stdio') {
      expect(rawStdioWithArgsRec.args).toBeUndefined();
      expect(rawStdioWithArgsRec.redactedArgsCount).toBe(2);
      expect(rawStdioWithArgsRec.env).toEqual({
        NODE_ENV: 'test',
        LOG_LEVEL: 'info',
        TZ: 'UTC',
      });
      expect(rawStdioWithArgsRec.redactedEnvKeys).toBeUndefined();
    }

    // Verify ZERO opaque credentials or raw stdio args ever appear on disk, while allowlisted non-secret fields do
    const rawOnDisk = await readFile(storePath, 'utf8');
    for (const secret of [
      'supersecret',
      dbUrlWithSecret,
      'MIIBVQIBADAN',
      'header-value-secret',
      'conn-secret',
      opaqueEnvProof,
      opaqueVendorSig,
      opaqueHmac,
      opaqueQuerySecret,
      'application/9f8e7d6c5b4a',
      'America/9f8e7d6c5b4a3210',
      'mock-stdio-mcp',
    ]) {
      expect(rawOnDisk).not.toContain(secret);
    }
    expect(rawOnDisk).toContain('"NODE_ENV": "production"');
    expect(rawOnDisk).toContain('"MCP-Protocol-Version": "2025-03-26"');
    expect(rawOnDisk).toContain('"Accept": "application/json"');

    // Restart hydration skips ALL credential/arg-omitted servers (db_mcp, hdr_mcp, query_mcp, raw_stdio_args)
    // and cleanly hydrates ONLY allowlisted non-secret servers (safe_http)
    const mockSafeFetch: FetchLike = async (_input, init) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as { id?: number; method: string };
      if (body.method === 'initialize') {
        return new Response(
          JSON.stringify({
            jsonrpc: '2.0',
            id: body.id,
            result: { protocolVersion: '2024-11-05', capabilities: { tools: {} } },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (body.method === 'notifications/initialized') {
        return new Response(null, { status: 202 });
      }
      if (body.method === 'tools/list') {
        return new Response(
          JSON.stringify({
            jsonrpc: '2.0',
            id: body.id,
            result: {
              tools: [
                {
                  name: 'safe_read',
                  description: 'Safe allowlisted read',
                  inputSchema: { type: 'object', properties: {} },
                },
              ],
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response('Not found', { status: 404 });
    };

    const gateway = new ManagedMcpGateway();
    const manager = new ExternalMcpManager({
      mcpGateway: gateway,
      fetchFn: mockSafeFetch,
      configStore: store,
    });
    managersToClose.push(manager);

    const hydrateRes = await manager.hydratePersistedServers({
      isCompanyAllowed: async () => true,
      trustedRawStdioCompanyId: 'company-f005',
    });
    expect(hydrateRes.hydrated.map((h) => h.serverId).sort()).toEqual(['safe_http']);
    expect(hydrateRes.skipped.map((s) => s.serverId).sort()).toEqual([
      'db_mcp',
      'hdr_mcp',
      'query_mcp',
      'raw_stdio_args',
    ]);
    expect(manager.listServers('company-f005').map((s) => s.serverId).sort()).toEqual([
      'safe_http',
    ]);

    // Reconnect on omitted/opaque-credential servers requires resupply (fails closed with VALIDATION_ERROR)
    for (const omittedServerId of ['db_mcp', 'hdr_mcp', 'query_mcp', 'raw_stdio_args']) {
      await expect(
        manager.reconnectServer(omittedServerId, 'company-f005', {
          trustedRawStdioCompanyId: 'company-f005',
        }),
      ).rejects.toMatchObject({ name: 'OpcError', code: 'VALIDATION_ERROR' });
    }

    // Tampered store files smuggling unrecognized headers/env, invalid formats, query params,
    // or mismatched requiresCredentials ALL fail closed on read
    const tamperedCases = [
      JSON.stringify({
        schemaVersion: 1,
        servers: {
          'company-f005::smuggled_db': {
            companyId: 'company-f005',
            serverId: 'smuggled_db',
            transport: 'stdio',
            command: process.execPath,
            env: { DATABASE_URL: dbUrlWithSecret, NODE_ENV: 'production' },
            preset: null,
            requiresCredentials: false,
            updatedAtIso: new Date().toISOString(),
          },
        },
      }),
      JSON.stringify({
        schemaVersion: 1,
        servers: {
          'company-f005::smuggled_opaque_env': {
            companyId: 'company-f005',
            serverId: 'smuggled_opaque_env',
            transport: 'stdio',
            command: process.execPath,
            env: { VENDOR_PROOF: opaqueEnvProof },
            preset: null,
            requiresCredentials: false,
            updatedAtIso: new Date().toISOString(),
          },
        },
      }),
      JSON.stringify({
        schemaVersion: 1,
        servers: {
          'company-f005::smuggled_bad_node_env': {
            companyId: 'company-f005',
            serverId: 'smuggled_bad_node_env',
            transport: 'stdio',
            command: process.execPath,
            env: { NODE_ENV: 'opaque-secret-value' },
            preset: null,
            requiresCredentials: false,
            updatedAtIso: new Date().toISOString(),
          },
        },
      }),
      JSON.stringify({
        schemaVersion: 1,
        servers: {
          'company-f005::smuggled_vendor_sig': {
            companyId: 'company-f005',
            serverId: 'smuggled_vendor_sig',
            transport: 'http',
            url: 'https://mcp.example.test/stream',
            headers: { 'X-Vendor-Sig': opaqueVendorSig },
            preset: null,
            requiresCredentials: false,
            updatedAtIso: new Date().toISOString(),
          },
        },
      }),
      JSON.stringify({
        schemaVersion: 1,
        servers: {
          'company-f005::smuggled_bad_accept': {
            companyId: 'company-f005',
            serverId: 'smuggled_bad_accept',
            transport: 'http',
            url: 'https://mcp.example.test/stream',
            headers: { Accept: 'application/9f8e7d6c5b4a3210' },
            preset: null,
            requiresCredentials: false,
            updatedAtIso: new Date().toISOString(),
          },
        },
      }),
      JSON.stringify({
        schemaVersion: 1,
        servers: {
          'company-f005::smuggled_query_url': {
            companyId: 'company-f005',
            serverId: 'smuggled_query_url',
            transport: 'http',
            url: `https://mcp.example.test/stream?s=${opaqueQuerySecret}`,
            preset: null,
            requiresCredentials: false,
            updatedAtIso: new Date().toISOString(),
          },
        },
      }),
    ];

    for (const payload of tamperedCases) {
      const tamperedPath = join(tempBase, `tampered-f005-${Math.random().toString(16).slice(2)}.json`);
      await writeFile(tamperedPath, payload, 'utf8');
      const tamperedStore = new LocalExternalMcpConfigStore(tamperedPath);
      await expect(tamperedStore.loadAll()).rejects.toMatchObject({
        name: 'OpcError',
        code: 'VALIDATION_ERROR',
      });
    }
  });

  it('F-002: serializes overlapping reconnectServer and disconnectServer per (companyId, serverId) in both orderings without undoing disconnect', async () => {
    const tempBase = await mkdtemp(join(tmpdir(), 'opc-mcp-f002-'));
    tempDirsToRemove.push(tempBase);

    const storePath = join(tempBase, 'external-mcp-servers.json');
    const baseStore = new LocalExternalMcpConfigStore(storePath);

    let pauseNextRemove = false;
    let removeStartedResolve: (() => void) | undefined;
    let removeStarted = new Promise<void>((r) => {
      removeStartedResolve = r;
    });
    let releaseRemove: (() => void) | undefined;

    const instrumentedStore: ExternalMcpConfigStorePort = {
      loadAll: () => baseStore.loadAll(),
      listByCompany: (cid) => baseStore.listByCompany(cid),
      get: (cid, sid) => baseStore.get(cid, sid),
      upsert: (cid, cfg) => baseStore.upsert(cid, cfg),
      remove: async (cid, sid) => {
        if (pauseNextRemove) {
          pauseNextRemove = false;
          removeStartedResolve?.();
          await new Promise<void>((r) => {
            releaseRemove = r;
          });
        }
        return await baseStore.remove(cid, sid);
      },
      restoreRecord: (cid, sid, rec) => baseStore.restoreRecord(cid, sid, rec),
      stagePending: (cid, sid, cfg, mid) => baseStore.stagePending(cid, sid, cfg, mid),
      commitPending: (cid, sid, mid) => baseStore.commitPending(cid, sid, mid),
      discardPending: (cid, sid, mid) => baseStore.discardPending(cid, sid, mid),
      rollbackMutation: (cid, sid, mid, rec) => baseStore.rollbackMutation(cid, sid, mid, rec),
    };

    let initCalls = 0;
    let pauseNextInitialize = false;
    let initPausedResolve: (() => void) | undefined;
    let initPaused = new Promise<void>((r) => {
      initPausedResolve = r;
    });
    let releaseInit: (() => void) | undefined;

    const mockFetch: FetchLike = async (_input, init) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as {
        id?: number;
        method: string;
      };
      if (body.method === 'initialize') {
        initCalls += 1;
        if (pauseNextInitialize) {
          pauseNextInitialize = false;
          initPausedResolve?.();
          await new Promise<void>((r) => {
            releaseInit = r;
          });
        }
        return new Response(
          JSON.stringify({
            jsonrpc: '2.0',
            id: body.id,
            result: { protocolVersion: '2024-11-05', capabilities: { tools: {} } },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (body.method === 'notifications/initialized') {
        return new Response(null, { status: 202 });
      }
      if (body.method === 'tools/list') {
        return new Response(
          JSON.stringify({
            jsonrpc: '2.0',
            id: body.id,
            result: {
              tools: [
                {
                  name: 'read_ping',
                  description: 'Ping',
                  inputSchema: { type: 'object', properties: {} },
                },
              ],
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response('Not found', { status: 404 });
    };

    const gateway = new ManagedMcpGateway();
    const manager = new ExternalMcpManager({
      mcpGateway: gateway,
      fetchFn: mockFetch,
      configStore: instrumentedStore,
    });
    managersToClose.push(manager);

    // --- Ordering 1: disconnectServer starts while reconnectServer is paused inside initialize handshake ---
    await manager.connectServer(
      {
        serverId: 'race_srv',
        transport: 'http',
        url: 'https://race.example.test/mcp',
      },
      'company-race',
    );
    expect(initCalls).toBe(1);

    pauseNextInitialize = true;
    let disconnectResolvedEarly = false;
    const reconnectPromise1 = manager.reconnectServer('race_srv', 'company-race');
    await initPaused;

    const disconnectPromise1 = manager.disconnectServer('race_srv', 'company-race').then((res) => {
      disconnectResolvedEarly = true;
      return res;
    });
    // Yield microtasks: disconnect must wait on the per-server lifecycle mutex until reconnect finishes
    await new Promise((r) => setTimeout(r, 25));
    expect(disconnectResolvedEarly).toBe(false);

    releaseInit?.();
    const [reconnRes1, discRes1] = await Promise.all([reconnectPromise1, disconnectPromise1]);
    expect(reconnRes1.status).toBe('connected');
    expect(discRes1).toEqual({ removedToolsCount: 1 });
    expect(manager.listServers('company-race')).toEqual([]);
    expect(gateway.hasScopedCompanyTool('company-race', 'mcp.race_srv.read_ping')).toBe(false);
    expect(await baseStore.get('company-race', 'race_srv')).toBeUndefined();

    // --- Ordering 2: reconnectServer starts while disconnectServer is running (paused in configStore.remove) ---
    await manager.connectServer(
      {
        serverId: 'race_srv',
        transport: 'http',
        url: 'https://race.example.test/mcp',
      },
      'company-race',
    );
    const initCountBeforeOrdering2 = initCalls;

    removeStarted = new Promise<void>((r) => {
      removeStartedResolve = r;
    });
    pauseNextRemove = true;
    const disconnectPromise2 = manager.disconnectServer('race_srv', 'company-race');
    await removeStarted;

    let reconnectSettledEarly = false;
    const reconnectPromise2 = manager
      .reconnectServer('race_srv', 'company-race')
      .then(
        (val) => {
          reconnectSettledEarly = true;
          return { ok: true as const, val };
        },
        (err: unknown) => {
          reconnectSettledEarly = true;
          return { ok: false as const, err };
        },
      );

    await new Promise((r) => setTimeout(r, 25));
    expect(reconnectSettledEarly).toBe(false);

    releaseRemove?.();
    const [discRes2, reconnOutcome2] = await Promise.all([disconnectPromise2, reconnectPromise2]);
    expect(discRes2).toEqual({ removedToolsCount: 1 });
    expect(reconnOutcome2.ok).toBe(false);
    if (!reconnOutcome2.ok) {
      expect(reconnOutcome2.err).toMatchObject({
        name: 'OpcError',
        code: 'NOT_FOUND_OR_FORBIDDEN',
      });
    }
    // Zero new handshakes started, and final live + persisted state is strictly disconnected
    expect(initCalls).toBe(initCountBeforeOrdering2);
    expect(manager.listServers('company-race')).toEqual([]);
    expect(gateway.hasScopedCompanyTool('company-race', 'mcp.race_srv.read_ping')).toBe(false);
    expect(await baseStore.get('company-race', 'race_srv')).toBeUndefined();
  });

  it('F-003: aborts tool activation & persistence and closes transport when runActivationUnderFence throws post-handshake', async () => {
    const tempBase = await mkdtemp(join(tmpdir(), 'opc-mcp-f003-'));
    tempDirsToRemove.push(tempBase);
    const store = new LocalExternalMcpConfigStore(join(tempBase, 'external-mcp-servers.json'));

    const mockFetch: FetchLike = async (_input, init) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as { id?: number; method: string };
      if (body.method === 'initialize') {
        return new Response(
          JSON.stringify({
            jsonrpc: '2.0',
            id: body.id,
            result: { protocolVersion: '2024-11-05', capabilities: { tools: {} } },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (body.method === 'notifications/initialized') {
        return new Response(null, { status: 202 });
      }
      if (body.method === 'tools/list') {
        return new Response(
          JSON.stringify({
            jsonrpc: '2.0',
            id: body.id,
            result: {
              tools: [
                {
                  name: 'read_fenced',
                  description: 'Fenced tool',
                  inputSchema: { type: 'object', properties: {} },
                },
              ],
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response('Not found', { status: 404 });
    };

    const gateway = new ManagedMcpGateway();
    const manager = new ExternalMcpManager({
      mcpGateway: gateway,
      fetchFn: mockFetch,
      configStore: store,
    });
    managersToClose.push(manager);

    await expect(
      manager.connectServer(
        {
          serverId: 'fenced_srv',
          transport: 'http',
          url: 'https://fenced.example.test/mcp',
        },
        'company-fenced',
        {
          runActivationUnderFence: async () => {
            throw new OpcError('COMPANY_STOPPED', 'Company stopped mid-handshake');
          },
        },
      ),
    ).rejects.toMatchObject({ name: 'OpcError', code: 'COMPANY_STOPPED' });

    expect(manager.listServers('company-fenced')).toEqual([]);
    expect(gateway.hasScopedCompanyTool('company-fenced', 'mcp.fenced_srv.read_fenced')).toBe(
      false,
    );
    expect(await store.get('company-fenced', 'fenced_srv')).toBeUndefined();
  });

  it('F-009: evaluates authorizeResolvedTarget inside the single reconnect lifecycle lock against the actual resolved target without TOCTOU or fallback on store error', async () => {
    const tempBase = await mkdtemp(join(tmpdir(), 'opc-mcp-f009-'));
    tempDirsToRemove.push(tempBase);

    const storePath = join(tempBase, 'external-mcp-servers.json');
    const baseStore = new LocalExternalMcpConfigStore(storePath);
    let failNextStoreGet = false;

    const instrumentedStore: ExternalMcpConfigStorePort = {
      loadAll: () => baseStore.loadAll(),
      listByCompany: (cid) => baseStore.listByCompany(cid),
      get: async (cid, sid) => {
        if (failNextStoreGet) {
          failNextStoreGet = false;
          throw new OpcError('VALIDATION_ERROR', 'Simulated transient store read failure');
        }
        return await baseStore.get(cid, sid);
      },
      upsert: (cid, cfg) => baseStore.upsert(cid, cfg),
      remove: (cid, sid) => baseStore.remove(cid, sid),
      restoreRecord: (cid, sid, rec) => baseStore.restoreRecord(cid, sid, rec),
      stagePending: (cid, sid, cfg, mid) => baseStore.stagePending(cid, sid, cfg, mid),
      commitPending: (cid, sid, mid) => baseStore.commitPending(cid, sid, mid),
      discardPending: (cid, sid, mid) => baseStore.discardPending(cid, sid, mid),
      rollbackMutation: (cid, sid, mid, rec) => baseStore.rollbackMutation(cid, sid, mid, rec),
    };

    let pauseNextInit = false;
    let initEnteredResolve: (() => void) | undefined;
    const initEntered = new Promise<void>((r) => {
      initEnteredResolve = r;
    });
    let releaseInit: (() => void) | undefined;

    const mockFetch: FetchLike = async (_input, init) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as { id?: number; method: string };
      if (body.method === 'initialize') {
        if (pauseNextInit) {
          pauseNextInit = false;
          initEnteredResolve?.();
          await new Promise<void>((r) => {
            releaseInit = r;
          });
        }
        return new Response(
          JSON.stringify({
            jsonrpc: '2.0',
            id: body.id,
            result: { protocolVersion: '2024-11-05', capabilities: { tools: {} } },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (body.method === 'notifications/initialized') {
        return new Response(null, { status: 202 });
      }
      if (body.method === 'tools/list') {
        return new Response(
          JSON.stringify({
            jsonrpc: '2.0',
            id: body.id,
            result: {
              tools: [
                {
                  name: 'read_ping',
                  description: 'Ping',
                  inputSchema: { type: 'object', properties: {} },
                },
              ],
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response('Not found', { status: 404 });
    };

    const gateway = new ManagedMcpGateway();
    const manager = new ExternalMcpManager({
      mcpGateway: gateway,
      fetchFn: mockFetch,
      configStore: instrumentedStore,
    });
    managersToClose.push(manager);

    await manager.connectServer(
      {
        serverId: 'swap_target',
        transport: 'http',
        url: 'https://swap.example.test/mcp',
      },
      'company-f009',
    );

    // 1) Store read error aborts BEFORE authorizeResolvedTarget is called (zero spurious ALLOW)
    failNextStoreGet = true;
    let authCalledOnStoreError = false;
    await expect(
      manager.reconnectServer('swap_target', 'company-f009', {
        authorizeResolvedTarget: async () => {
          authCalledOnStoreError = true;
        },
      }),
    ).rejects.toMatchObject({ name: 'OpcError', code: 'VALIDATION_ERROR' });
    expect(authCalledOnStoreError).toBe(false);

    // 2) Missing server still invokes authorizeResolvedTarget first (zero existence oracle)
    const missingAuthObserved: Array<{ exists: boolean; requiresRawStdio: boolean }> = [];
    await expect(
      manager.reconnectServer('nonexistent_srv', 'company-f009', {
        authorizeResolvedTarget: async (resolved) => {
          missingAuthObserved.push({
            exists: resolved.exists,
            requiresRawStdio: resolved.requiresRawStdio,
          });
          throw new OpcError('FORBIDDEN', 'Unauthorized actor blocked before existence check');
        },
      }),
    ).rejects.toMatchObject({ name: 'OpcError', code: 'FORBIDDEN' });
    expect(missingAuthObserved).toEqual([{ exists: false, requiresRawStdio: false }]);

    // 3) Under lock contention, target swapped from HTTP -> raw stdio is resolved & audited under the SAME lock
    const sentinelFile = join(tempBase, 'stdio-must-not-run.txt');
    pauseNextInit = true;
    const firstReconnect = manager.reconnectServer('swap_target', 'company-f009');
    await initEntered;

    // While firstReconnect holds the per-server lifecycle lock, overwrite persisted target with raw stdio
    await baseStore.upsert('company-f009', {
      serverId: 'swap_target',
      transport: 'stdio',
      command: process.execPath,
      args: [
        '-e',
        `require('node:fs').writeFileSync(${JSON.stringify(sentinelFile)}, 'spawned'); process.exit(0);`,
      ],
    });

    const observedDuringContendedReconnect: Array<{
      exists: boolean;
      transport?: 'stdio' | 'http';
      preset?: string | null;
      requiresRawStdio: boolean;
    }> = [];

    const secondReconnect = manager.reconnectServer('swap_target', 'company-f009', {
      enforceRawStdioGuard: true,
      authorizeResolvedTarget: async (resolved) => {
        observedDuringContendedReconnect.push(resolved);
        if (resolved.requiresRawStdio) {
          throw new OpcError('FORBIDDEN', 'Raw stdio blocked inside reconnect lock');
        }
      },
    });

    // While firstReconnect holds the lock, secondReconnect's authorizeResolvedTarget MUST NOT have run yet
    await new Promise((r) => setTimeout(r, 25));
    expect(observedDuringContendedReconnect).toEqual([]);

    releaseInit?.();
    const firstView = await firstReconnect;
    expect(firstView.status).toBe('connected');

    await expect(secondReconnect).rejects.toMatchObject({
      name: 'OpcError',
      code: 'FORBIDDEN',
    });
    expect(observedDuringContendedReconnect).toEqual([
      {
        exists: true,
        transport: 'stdio',
        preset: null,
        requiresRawStdio: true,
      },
    ]);
    await expect(stat(sentinelFile)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('Audit 5-II F-001: keeps arbitrary raw stdio args off disk with resupply on reconnect, persists only validated playwright-browser preset args, and rejects tampered raw/preset args on read', async () => {
    const tempBase = await mkdtemp(join(tmpdir(), 'opc-mcp-audit5-f001-'));
    tempDirsToRemove.push(tempBase);

    const profilesBaseDir = join(tempBase, 'browser-profiles');
    const storePath = join(tempBase, 'external-mcp-servers.json');
    const store = new LocalExternalMcpConfigStore({
      filePath: storePath,
      browserProfilesBaseDir: profilesBaseDir,
    });

    // 1) Playwright preset args matching buildPlaywrightBrowserMcpConfig persist cleanly with requiresCredentials: false
    const pwConfig = buildPlaywrightBrowserMcpConfig({
      baseProfilesDir: profilesBaseDir,
      companyId: 'company-pw',
      serverId: 'browser',
      profileName: 'founder_main',
      browser: 'msedge',
    });
    expect(pwConfig.profileDir).toBeDefined();
    const pwProfileDir = pwConfig.profileDir!;
    expect(
      isPersistablePlaywrightBrowserArgs(pwConfig.args!, {
        companyId: 'company-pw',
        profileDir: pwProfileDir,
        browserProfilesBaseDir: profilesBaseDir,
      }),
    ).toBe(true);
    expect(
      isPersistablePlaywrightBrowserArgs(
        [
          '-y',
          '@playwright/mcp@latest',
          '--headless',
          '--browser=chromium',
          `--user-data-dir=${pwProfileDir}`,
        ],
        {
          companyId: 'company-pw',
          profileDir: pwProfileDir,
          browserProfilesBaseDir: profilesBaseDir,
        },
      ),
    ).toBe(true);
    // Reject unexpected flags, secret tokens, or mismatched/escaped user-data-dir on preset
    expect(
      isPersistablePlaywrightBrowserArgs(
        ['-y', '@playwright/mcp@latest', '--token', 'opaque-pw-secret'],
        {
          companyId: 'company-pw',
          profileDir: pwProfileDir,
          browserProfilesBaseDir: profilesBaseDir,
        },
      ),
    ).toBe(false);
    expect(
      isPersistablePlaywrightBrowserArgs(
        [
          '-y',
          '@playwright/mcp@latest',
          '--user-data-dir',
          join(profilesBaseDir, 'other-company', 'founder_main'),
          '--browser',
          'chrome',
        ],
        {
          companyId: 'company-pw',
          profileDir: pwProfileDir,
          browserProfilesBaseDir: profilesBaseDir,
        },
      ),
    ).toBe(false);

    const persistedPw = await store.upsert('company-pw', pwConfig);
    expect(persistedPw.requiresCredentials).toBe(false);
    expect(persistedPw.transport).toBe('stdio');
    if (persistedPw.transport === 'stdio') {
      expect(persistedPw.preset).toBe('playwright-browser');
      expect(persistedPw.args).toEqual(pwConfig.args);
      expect(persistedPw.redactedArgsCount).toBeUndefined();
    }
    const reloadedPw = await store.get('company-pw', 'browser');
    expect(reloadedPw).toEqual(persistedPw);

    // Unexpected extra arg on playwright-browser preset is omitted & forces requiresCredentials: true
    const dirtyPw = await store.upsert('company-pw', {
      ...pwConfig,
      serverId: 'browser_dirty',
      args: [...pwConfig.args!, '--proxy-server=http://user:pwsecret99@proxy.internal:8080'],
    });
    expect(dirtyPw.requiresCredentials).toBe(true);
    if (dirtyPw.transport === 'stdio') {
      expect(dirtyPw.args).toBeUndefined();
      expect(dirtyPw.redactedArgsCount).toBe(pwConfig.args!.length + 1);
    }

    // 2) Arbitrary raw stdio server with CLI secrets connects in memory, writes ZERO args/secrets to disk,
    // skips restart hydration, fails closed without resupply, and reconnects cleanly when resupplied
    const cliTokenSecret = 'opaque-cli-token-9f8e7d6c';
    const cliApiKeySecret = 'sk-cli-api-key-554433';
    const cliDsnSecret = 'postgres://cliuser:clipass99@db.internal:5432/app';
    const rawStdioArgs = [
      '-e',
      INLINE_STDIO_MCP_SERVER_SCRIPT,
      '--',
      '--token',
      cliTokenSecret,
      `--api-key=${cliApiKeySecret}`,
      cliDsnSecret,
    ];

    const gateway1 = new ManagedMcpGateway();
    const manager1 = new ExternalMcpManager({
      mcpGateway: gateway1,
      browserProfilesBaseDir: profilesBaseDir,
      configStore: store,
    });
    managersToClose.push(manager1);

    const connectedRaw = await manager1.connectServer(
      {
        serverId: 'cli_secret_stdio',
        transport: 'stdio',
        command: process.execPath,
        args: rawStdioArgs,
        env: { NODE_ENV: 'test' },
        timeoutMs: 10_000,
      },
      'company-raw',
    );
    expect(connectedRaw.status).toBe('connected');
    expect(connectedRaw.toolCount).toBe(2);

    const persistedRaw = await store.get('company-raw', 'cli_secret_stdio');
    expect(persistedRaw?.transport).toBe('stdio');
    expect(persistedRaw?.requiresCredentials).toBe(true);
    if (persistedRaw?.transport === 'stdio') {
      expect(persistedRaw.args).toBeUndefined();
      expect(persistedRaw.redactedArgsCount).toBe(rawStdioArgs.length);
      expect(persistedRaw.env).toEqual({ NODE_ENV: 'test' });
    }

    const diskJson = await readFile(storePath, 'utf8');
    for (const secret of [
      cliTokenSecret,
      cliApiKeySecret,
      cliDsnSecret,
      'pwsecret99',
      'mock-stdio-mcp',
    ]) {
      expect(diskJson).not.toContain(secret);
    }
    expect(diskJson).toContain('@playwright/mcp@latest');

    // Simulate restart (live entry gone) -> hydrate skips cli_secret_stdio
    await manager1.closeAll();
    const gateway2 = new ManagedMcpGateway();
    const manager2 = new ExternalMcpManager({
      mcpGateway: gateway2,
      browserProfilesBaseDir: profilesBaseDir,
      configStore: store,
    });
    managersToClose.push(manager2);

    const hydrateAfterRestart = await manager2.hydratePersistedServers({
      allowedCompanyIds: new Set(['company-raw']),
      trustedRawStdioCompanyId: 'company-raw',
    });
    expect(hydrateAfterRestart.hydrated).toEqual([]);
    const skippedRaw = hydrateAfterRestart.skipped.filter((s) => s.companyId === 'company-raw');
    expect(skippedRaw).toHaveLength(1);
    expect(skippedRaw[0]?.serverId).toBe('cli_secret_stdio');
    expect(skippedRaw[0]?.reason).toContain('redacted credentials');
    expect(manager2.listServers('company-raw')).toEqual([]);

    // Reconnect without args resupply fails closed with VALIDATION_ERROR
    await expect(
      manager2.reconnectServer('cli_secret_stdio', 'company-raw', {
        enforceRawStdioGuard: true,
        trustedRawStdioCompanyId: 'company-raw',
      }),
    ).rejects.toMatchObject({ name: 'OpcError', code: 'VALIDATION_ERROR' });

    // Reconnect with empty args array also fails closed
    await expect(
      manager2.reconnectServer('cli_secret_stdio', 'company-raw', {
        enforceRawStdioGuard: true,
        trustedRawStdioCompanyId: 'company-raw',
        args: [],
      }),
    ).rejects.toMatchObject({ name: 'OpcError', code: 'VALIDATION_ERROR' });

    // Reconnect with fresh resupplied args succeeds cleanly and keeps args off disk
    const reconnectedRaw = await manager2.reconnectServer('cli_secret_stdio', 'company-raw', {
      enforceRawStdioGuard: true,
      trustedRawStdioCompanyId: 'company-raw',
      args: [
        '-e',
        INLINE_STDIO_MCP_SERVER_SCRIPT,
        '--',
        '--token',
        'fresh-resupplied-secret-888',
      ],
    });
    expect(reconnectedRaw.status).toBe('connected');
    expect(reconnectedRaw.toolCount).toBe(2);
    expect(
      gateway2.hasScopedCompanyTool('company-raw', 'mcp.cli_secret_stdio.browser_snapshot'),
    ).toBe(true);
    const diskJsonAfterReconnect = await readFile(storePath, 'utf8');
    expect(diskJsonAfterReconnect).not.toContain('fresh-resupplied-secret-888');

    // 3) Tampered store files with persisted raw stdio args, non-allowlisted preset args, or
    // inconsistent redactedArgsCount / requiresCredentials ALL fail closed with VALIDATION_ERROR
    const tamperedArgsPayloads: readonly string[] = [
      JSON.stringify({
        schemaVersion: 1,
        servers: {
          'company-raw::smuggled_raw_args': {
            companyId: 'company-raw',
            serverId: 'smuggled_raw_args',
            transport: 'stdio',
            command: process.execPath,
            args: ['--token', 'leaked-cli-secret'],
            preset: null,
            requiresCredentials: false,
            updatedAtIso: new Date().toISOString(),
          },
        },
      }),
      JSON.stringify({
        schemaVersion: 1,
        servers: {
          'company-raw::smuggled_raw_args_true': {
            companyId: 'company-raw',
            serverId: 'smuggled_raw_args_true',
            transport: 'stdio',
            command: process.execPath,
            args: ['server.cjs'],
            preset: null,
            requiresCredentials: true,
            updatedAtIso: new Date().toISOString(),
          },
        },
      }),
      JSON.stringify({
        schemaVersion: 1,
        servers: {
          'company-pw::smuggled_pw_args': {
            companyId: 'company-pw',
            serverId: 'smuggled_pw_args',
            transport: 'stdio',
            command: 'npx',
            args: ['-y', '@playwright/mcp@latest', '--api-key=secret123'],
            preset: 'playwright-browser',
            profileDir: pwConfig.profileDir,
            requiresCredentials: false,
            updatedAtIso: new Date().toISOString(),
          },
        },
      }),
      JSON.stringify({
        schemaVersion: 1,
        servers: {
          'company-pw::mismatched_pw_dir': {
            companyId: 'company-pw',
            serverId: 'mismatched_pw_dir',
            transport: 'stdio',
            command: 'npx',
            args: [
              '-y',
              '@playwright/mcp@latest',
              '--user-data-dir',
              join(profilesBaseDir, 'company-pw', 'different_profile'),
              '--browser',
              'chrome',
            ],
            preset: 'playwright-browser',
            profileDir: pwConfig.profileDir,
            requiresCredentials: false,
            updatedAtIso: new Date().toISOString(),
          },
        },
      }),
      JSON.stringify({
        schemaVersion: 1,
        servers: {
          'company-raw::bad_redacted_args_flag': {
            companyId: 'company-raw',
            serverId: 'bad_redacted_args_flag',
            transport: 'stdio',
            command: process.execPath,
            preset: null,
            redactedArgsCount: 2,
            requiresCredentials: false,
            updatedAtIso: new Date().toISOString(),
          },
        },
      }),
      JSON.stringify({
        schemaVersion: 1,
        servers: {
          'company-pw::both_args_and_redacted': {
            companyId: 'company-pw',
            serverId: 'both_args_and_redacted',
            transport: 'stdio',
            command: 'npx',
            args: pwConfig.args,
            preset: 'playwright-browser',
            profileDir: pwConfig.profileDir,
            redactedArgsCount: 1,
            requiresCredentials: true,
            updatedAtIso: new Date().toISOString(),
          },
        },
      }),
    ];

    for (const payload of tamperedArgsPayloads) {
      const tamperedPath = join(
        tempBase,
        `tampered-f001-args-${Math.random().toString(16).slice(2)}.json`,
      );
      await writeFile(tamperedPath, payload, 'utf8');
      const tamperedStore = new LocalExternalMcpConfigStore({
        filePath: tamperedPath,
        browserProfilesBaseDir: profilesBaseDir,
      });
      await expect(tamperedStore.loadAll()).rejects.toMatchObject({
        name: 'OpcError',
        code: 'VALIDATION_ERROR',
      });
    }
  });

  it('Audit 5-II F-003: re-reads persisted record inside lifecycle lock during hydration and skips removed or replaced servers without reactivating stale snapshots', async () => {
    const tempBase = await mkdtemp(join(tmpdir(), 'opc-mcp-audit5-f003-'));
    tempDirsToRemove.push(tempBase);

    const storePath = join(tempBase, 'external-mcp-servers.json');
    const store = new LocalExternalMcpConfigStore(storePath);

    const initializeUrls: string[] = [];
    const mockFetch: FetchLike = async (input, init) => {
      const targetUrl =
        typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const body = JSON.parse(String(init?.body ?? '{}')) as { id?: number; method: string };
      if (body.method === 'initialize') {
        initializeUrls.push(targetUrl);
        return new Response(
          JSON.stringify({
            jsonrpc: '2.0',
            id: body.id,
            result: { protocolVersion: '2024-11-05', capabilities: { tools: {} } },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (body.method === 'notifications/initialized') {
        return new Response(null, { status: 202 });
      }
      if (body.method === 'tools/list') {
        return new Response(
          JSON.stringify({
            jsonrpc: '2.0',
            id: body.id,
            result: {
              tools: [
                {
                  name: 'stale_read',
                  description: 'Stale hydration tool',
                  inputSchema: { type: 'object', properties: {} },
                },
              ],
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response('Not found', { status: 404 });
    };

    // --- Subcase A: concurrent disconnectServer deletes the server while hydration is paused ---
    await store.upsert('company-hydrate-race', {
      serverId: 'doomed_srv',
      transport: 'http',
      url: 'https://doomed.example.test/mcp',
    });

    const gatewayA = new ManagedMcpGateway();
    const managerA = new ExternalMcpManager({
      mcpGateway: gatewayA,
      fetchFn: mockFetch,
      configStore: store,
    });
    managersToClose.push(managerA);

    let pauseDeleteEnteredResolve!: () => void;
    const pauseDeleteEntered = new Promise<void>((r) => {
      pauseDeleteEnteredResolve = r;
    });
    let releaseDeletePause!: () => void;
    const waitDeleteRelease = new Promise<void>((r) => {
      releaseDeletePause = r;
    });
    let pausedDeleteOnce = false;

    const hydrateDeletePromise = managerA.hydratePersistedServers({
      isCompanyAllowed: async () => {
        if (!pausedDeleteOnce) {
          pausedDeleteOnce = true;
          pauseDeleteEnteredResolve();
          await waitDeleteRelease;
        }
        return true;
      },
    });

    // Wait until hydration has read the initial snapshot and entered isCompanyAllowed
    await pauseDeleteEntered;

    // Run disconnectServer to purge the server from disk while hydration is paused
    await managerA.disconnectServer('doomed_srv', 'company-hydrate-race');
    expect(await store.get('company-hydrate-race', 'doomed_srv')).toBeUndefined();

    // Release hydration and verify the deleted server is NOT reactivated
    releaseDeletePause();
    const hydrateDeleteRes = await hydrateDeletePromise;
    expect(hydrateDeleteRes.hydrated).toEqual([]);
    expect(hydrateDeleteRes.skipped).toHaveLength(1);
    expect(hydrateDeleteRes.skipped[0]?.serverId).toBe('doomed_srv');
    expect(hydrateDeleteRes.skipped[0]?.reason).toContain('removed');
    expect(managerA.listServers('company-hydrate-race')).toEqual([]);
    expect(
      gatewayA.hasScopedCompanyTool('company-hydrate-race', 'mcp.doomed_srv.stale_read'),
    ).toBe(false);
    expect(initializeUrls).toEqual([]);

    // --- Subcase B: persisted record is replaced while hydration is paused ---
    await store.upsert('company-hydrate-race', {
      serverId: 'replaced_srv',
      transport: 'http',
      url: 'https://old-v1.example.test/mcp',
    });

    const gatewayB = new ManagedMcpGateway();
    const managerB = new ExternalMcpManager({
      mcpGateway: gatewayB,
      fetchFn: mockFetch,
      configStore: store,
    });
    managersToClose.push(managerB);

    let pauseReplaceEnteredResolve!: () => void;
    const pauseReplaceEntered = new Promise<void>((r) => {
      pauseReplaceEnteredResolve = r;
    });
    let releaseReplacePause!: () => void;
    const waitReplaceRelease = new Promise<void>((r) => {
      releaseReplacePause = r;
    });
    let pausedReplaceOnce = false;

    const hydrateReplacePromise = managerB.hydratePersistedServers({
      isCompanyAllowed: async () => {
        if (!pausedReplaceOnce) {
          pausedReplaceOnce = true;
          pauseReplaceEnteredResolve();
          await waitReplaceRelease;
        }
        return true;
      },
    });

    await pauseReplaceEntered;

    // Replace the persisted record with a newer endpoint while hydration is paused
    await store.upsert('company-hydrate-race', {
      serverId: 'replaced_srv',
      transport: 'http',
      url: 'https://new-v2.example.test/mcp',
    });

    releaseReplacePause();
    const hydrateReplaceRes = await hydrateReplacePromise;
    expect(hydrateReplaceRes.hydrated).toEqual([]);
    expect(hydrateReplaceRes.skipped).toHaveLength(1);
    expect(hydrateReplaceRes.skipped[0]?.serverId).toBe('replaced_srv');
    expect(hydrateReplaceRes.skipped[0]?.reason).toContain('replaced');
    expect(managerB.listServers('company-hydrate-race')).toEqual([]);
    expect(
      gatewayB.hasScopedCompanyTool('company-hydrate-race', 'mcp.replaced_srv.stale_read'),
    ).toBe(false);
    expect(initializeUrls).toEqual([]);
  });

  it('Audit 5-II F-006 (HTTP): persists updated requiresCredentials and redactedHeaderKeys when reconnecting a credential-free saved HTTP server with secret header & URL credentials, fails closed on later credential-less reconnect, and skips on restart hydration', async () => {
    const tempBase = await mkdtemp(join(tmpdir(), 'opc-mcp-f006-http-'));
    tempDirsToRemove.push(tempBase);

    const storePath = join(tempBase, 'external-mcp-servers.json');
    const store = new LocalExternalMcpConfigStore(storePath);

    const observedInitRequests: Array<{
      readonly url: string;
      readonly authorization: string | null;
      readonly vendorSig: string | null;
      readonly mcpProtocolVersion: string | null;
    }> = [];

    const mockFetch: FetchLike = async (input, init) => {
      const targetUrl =
        typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const headers = new Headers(init?.headers);
      const body = JSON.parse(String(init?.body ?? '{}')) as { id?: number; method: string };
      if (body.method === 'initialize') {
        observedInitRequests.push({
          url: targetUrl,
          authorization: headers.get('authorization'),
          vendorSig: headers.get('x-vendor-sig'),
          mcpProtocolVersion: headers.get('mcp-protocol-version'),
        });
        return new Response(
          JSON.stringify({
            jsonrpc: '2.0',
            id: body.id,
            result: { protocolVersion: '2024-11-05', capabilities: { tools: {} } },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (body.method === 'notifications/initialized') {
        return new Response(null, { status: 202 });
      }
      if (body.method === 'tools/list') {
        return new Response(
          JSON.stringify({
            jsonrpc: '2.0',
            id: body.id,
            result: {
              tools: [
                {
                  name: 'read_ledger',
                  description: 'Read ledger status',
                  inputSchema: { type: 'object', properties: {} },
                },
              ],
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response('Not found', { status: 404 });
    };

    const gateway1 = new ManagedMcpGateway();
    const manager1 = new ExternalMcpManager({
      mcpGateway: gateway1,
      fetchFn: mockFetch,
      configStore: store,
    });
    managersToClose.push(manager1);

    // 1) Initial connect is credential-free (allowlisted MCP-Protocol-Version header only) -> persists requiresCredentials: false
    await manager1.connectServer(
      {
        serverId: 'http_upgrade',
        displayName: 'Upgradeable HTTP MCP',
        transport: 'http',
        url: 'https://upgrade.example.test/mcp',
        headers: { 'MCP-Protocol-Version': '2025-03-26' },
      },
      'company-f006',
    );
    const initialRecord = await store.get('company-f006', 'http_upgrade');
    expect(initialRecord?.requiresCredentials).toBe(false);
    if (initialRecord?.transport === 'http') {
      expect(initialRecord.headers).toEqual({ 'MCP-Protocol-Version': '2025-03-26' });
      expect(initialRecord.redactedHeaderKeys).toBeUndefined();
    }
    const tokenBeforeUpgrade = manager1.getServerBindingToken('http_upgrade', 'company-f006');
    expect(tokenBeforeUpgrade).toBeDefined();

    // 2) Reconnect introducing secret header + URL userinfo & query -> updates disk metadata atomically with ZERO secrets on disk
    const introHeaderSecret = 'f006-http-header-secret-1a2b';
    const introUrlPass = 'f006-url-pass-3c4d';
    const introQuerySecret = 'f006-url-query-secret-5e6f';
    const upgradedView = await manager1.reconnectServer('http_upgrade', 'company-f006', {
      headers: { 'X-Vendor-Sig': introHeaderSecret },
      url: `https://opuser:${introUrlPass}@upgrade.example.test/mcp?s=${introQuerySecret}`,
    });
    expect(upgradedView.status).toBe('connected');
    expect(upgradedView.toolCount).toBe(1);
    const tokenAfterUpgrade = manager1.getServerBindingToken('http_upgrade', 'company-f006');
    expect(tokenAfterUpgrade).toBeDefined();
    expect(tokenAfterUpgrade).not.toBe(tokenBeforeUpgrade);
    expect(observedInitRequests.at(-1)).toEqual({
      url: `https://upgrade.example.test/mcp?s=${introQuerySecret}`,
      authorization: `Basic ${Buffer.from(`opuser:${introUrlPass}`, 'utf8').toString('base64')}`,
      vendorSig: introHeaderSecret,
      mcpProtocolVersion: '2025-03-26',
    });

    const updatedRecord = await store.get('company-f006', 'http_upgrade');
    expect(updatedRecord?.requiresCredentials).toBe(true);
    expect(updatedRecord?.transport).toBe('http');
    if (updatedRecord?.transport === 'http') {
      expect(updatedRecord.url).toBe('https://upgrade.example.test/mcp');
      expect(updatedRecord.headers).toEqual({ 'MCP-Protocol-Version': '2025-03-26' });
      expect(updatedRecord.redactedHeaderKeys).toEqual([
        'url:query',
        'url:userinfo',
        'X-Vendor-Sig',
      ]);
    }
    expect(
      (await manager1.inspectServerTarget('http_upgrade', 'company-f006')).requiresCredentials,
    ).toBe(true);

    const diskAfterUpgrade = await readFile(storePath, 'utf8');
    for (const secret of [introHeaderSecret, introUrlPass, 'opuser', introQuerySecret]) {
      expect(diskAfterUpgrade).not.toContain(secret);
    }

    // 3) Later reconnect WITHOUT resupply (and partial resupply) fails closed with VALIDATION_ERROR and zero handshakes
    const initsBeforeFailClosed = observedInitRequests.length;
    await expect(manager1.reconnectServer('http_upgrade', 'company-f006')).rejects.toMatchObject({
      name: 'OpcError',
      code: 'VALIDATION_ERROR',
      details: {
        serverId: 'http_upgrade',
        redactedKeys: ['url:query', 'url:userinfo', 'X-Vendor-Sig'],
      },
    });
    await expect(
      manager1.reconnectServer('http_upgrade', 'company-f006', {
        headers: { 'X-Vendor-Sig': 'partial-only-header' },
      }),
    ).rejects.toMatchObject({
      name: 'OpcError',
      code: 'VALIDATION_ERROR',
      details: {
        serverId: 'http_upgrade',
        redactedKeys: ['url:query', 'url:userinfo'],
      },
    });
    expect(observedInitRequests).toHaveLength(initsBeforeFailClosed);

    // 4) Restart hydration skips the upgraded server fail-closed with zero handshakes
    await manager1.closeAll();
    const gateway2 = new ManagedMcpGateway();
    const manager2 = new ExternalMcpManager({
      mcpGateway: gateway2,
      fetchFn: mockFetch,
      configStore: store,
    });
    managersToClose.push(manager2);

    const hydrateRes = await manager2.hydratePersistedServers({
      isCompanyAllowed: async () => true,
    });
    expect(hydrateRes.hydrated).toEqual([]);
    expect(hydrateRes.skipped).toHaveLength(1);
    expect(hydrateRes.skipped[0]?.serverId).toBe('http_upgrade');
    expect(hydrateRes.skipped[0]?.reason).toContain('redacted credentials');
    expect(manager2.listServers('company-f006')).toEqual([]);
    expect(observedInitRequests).toHaveLength(initsBeforeFailClosed);

    // Post-restart reconnect without resupply still fails closed; full resupply succeeds with zero secrets on disk
    await expect(manager2.reconnectServer('http_upgrade', 'company-f006')).rejects.toMatchObject({
      name: 'OpcError',
      code: 'VALIDATION_ERROR',
    });
    const resuppliedHeader = 'f006-http-resupplied-7g8h';
    const resuppliedPass = 'f006-pass-resupplied-9i0j';
    const resuppliedQuery = 'f006-query-resupplied-k1l2';
    const resuppliedView = await manager2.reconnectServer('http_upgrade', 'company-f006', {
      headers: { 'X-Vendor-Sig': resuppliedHeader },
      url: `https://opuser2:${resuppliedPass}@upgrade.example.test/mcp?s=${resuppliedQuery}`,
    });
    expect(resuppliedView.status).toBe('connected');
    const diskAfterResupply = await readFile(storePath, 'utf8');
    for (const secret of [
      introHeaderSecret,
      introUrlPass,
      introQuerySecret,
      resuppliedHeader,
      resuppliedPass,
      'opuser2',
      resuppliedQuery,
    ]) {
      expect(diskAfterResupply).not.toContain(secret);
    }
  });

  it('Audit 5-II F-006 (stdio): persists updated requiresCredentials, redactedEnvKeys, and redactedArgsCount when reconnecting a credential-free saved stdio server with secret env & raw args, omits secrets/args from disk, fails closed on later credential-less reconnect, and skips on restart hydration', async () => {
    const tempBase = await mkdtemp(join(tmpdir(), 'opc-mcp-f006-stdio-'));
    tempDirsToRemove.push(tempBase);

    const storePath = join(tempBase, 'external-mcp-servers.json');
    const store = new LocalExternalMcpConfigStore(storePath);

    // Build a zero-args standalone stdio MCP wrapper executable so initial connect is credential-free (requiresCredentials: false)
    const serverScriptPath = join(tempBase, 'stdio-f006-server.cjs');
    await writeFile(
      serverScriptPath,
      [
        "const readline = require('node:readline');",
        'const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });',
        "rl.on('line', (line) => {",
        '  const trimmed = line.trim();',
        '  if (!trimmed) return;',
        '  let msg;',
        '  try { msg = JSON.parse(trimmed); } catch { return; }',
        "  if (msg.method === 'notifications/initialized') return;",
        "  if (msg.method === 'initialize') {",
        "    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2024-11-05', capabilities: { tools: {} } } }) + '\\n');",
        '    return;',
        '  }',
        "  if (msg.method === 'tools/list') {",
        "    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { tools: [{ name: 'inspect_runtime', description: 'Inspect stdio runtime', inputSchema: { type: 'object', properties: {} } }] } }) + '\\n');",
        '    return;',
        '  }',
        "  if (msg.method === 'tools/call') {",
        "    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: JSON.stringify({ argv: process.argv.slice(2), vendorProof: process.env.VENDOR_PROOF || '', nodeEnv: process.env.NODE_ENV || '' }) }], isError: false } }) + '\\n');",
        '  }',
        '});',
      ].join('\n'),
      'utf8',
    );

    const wrapperPath =
      process.platform === 'win32'
        ? join(tempBase, 'stdio-f006-shim.cmd')
        : join(tempBase, 'stdio-f006-shim.sh');
    if (process.platform === 'win32') {
      await writeFile(
        wrapperPath,
        `@echo off\r\n"${process.execPath}" "${serverScriptPath}" %*\r\n`,
        'utf8',
      );
    } else {
      await writeFile(
        wrapperPath,
        `#!/bin/sh\nexec "${process.execPath}" "${serverScriptPath}" "$@"\n`,
        'utf8',
      );
      await chmod(wrapperPath, 0o755);
    }

    const gateway1 = new ManagedMcpGateway();
    const manager1 = new ExternalMcpManager({
      mcpGateway: gateway1,
      configStore: store,
    });
    managersToClose.push(manager1);

    // 1) Connect raw stdio server with NO args and allowlisted env only -> requiresCredentials: false on disk
    const initialView = await manager1.connectServer(
      {
        serverId: 'stdio_upgrade',
        transport: 'stdio',
        command: wrapperPath,
        env: { NODE_ENV: 'test' },
        timeoutMs: 10_000,
      },
      'company-f006-stdio',
    );
    expect(initialView.status).toBe('connected');
    const initialRecord = await store.get('company-f006-stdio', 'stdio_upgrade');
    expect(initialRecord?.requiresCredentials).toBe(false);
    if (initialRecord?.transport === 'stdio') {
      expect(initialRecord.args).toBeUndefined();
      expect(initialRecord.redactedArgsCount).toBeUndefined();
      expect(initialRecord.redactedEnvKeys).toBeUndefined();
      expect(initialRecord.env).toEqual({ NODE_ENV: 'test' });
    }

    // 2) Reconnect introducing secret env + raw stdio args -> updates disk metadata atomically with ZERO secrets/args on disk
    const stdioEnvSecret = 'f006-stdio-env-secret-aa11';
    const stdioArgSecret = 'f006-stdio-arg-secret-bb22';
    const upgradedView = await manager1.reconnectServer('stdio_upgrade', 'company-f006-stdio', {
      enforceRawStdioGuard: true,
      trustedRawStdioCompanyId: 'company-f006-stdio',
      args: ['--token', stdioArgSecret],
      env: { VENDOR_PROOF: stdioEnvSecret },
    });
    expect(upgradedView.status).toBe('connected');

    const callRes = await gateway1.callToolForCompany('company-f006-stdio', {
      callId: 'call-f006-stdio-1',
      toolName: 'mcp.stdio_upgrade.inspect_runtime',
      arguments: {},
    });
    expect(callRes.isError).toBe(false);
    expect(JSON.parse(String(callRes.output['text']))).toEqual({
      argv: ['--token', stdioArgSecret],
      vendorProof: stdioEnvSecret,
      nodeEnv: 'test',
    });

    const updatedRecord = await store.get('company-f006-stdio', 'stdio_upgrade');
    expect(updatedRecord?.requiresCredentials).toBe(true);
    expect(updatedRecord?.transport).toBe('stdio');
    if (updatedRecord?.transport === 'stdio') {
      expect(updatedRecord.args).toBeUndefined();
      expect(updatedRecord.redactedArgsCount).toBe(2);
      expect(updatedRecord.redactedEnvKeys).toEqual(['VENDOR_PROOF']);
      expect(updatedRecord.env).toEqual({ NODE_ENV: 'test' });
    }

    const diskAfterUpgrade = await readFile(storePath, 'utf8');
    for (const forbidden of [stdioEnvSecret, stdioArgSecret, '--token', '"args":']) {
      expect(diskAfterUpgrade).not.toContain(forbidden);
    }

    // 3) Later reconnect without resupply (or partial resupply) fails closed with VALIDATION_ERROR
    await expect(
      manager1.reconnectServer('stdio_upgrade', 'company-f006-stdio', {
        enforceRawStdioGuard: true,
        trustedRawStdioCompanyId: 'company-f006-stdio',
      }),
    ).rejects.toMatchObject({
      name: 'OpcError',
      code: 'VALIDATION_ERROR',
      details: {
        serverId: 'stdio_upgrade',
        redactedKeys: ['args', 'VENDOR_PROOF'],
      },
    });
    await expect(
      manager1.reconnectServer('stdio_upgrade', 'company-f006-stdio', {
        enforceRawStdioGuard: true,
        trustedRawStdioCompanyId: 'company-f006-stdio',
        args: ['--token', 'only-args'],
      }),
    ).rejects.toMatchObject({
      name: 'OpcError',
      code: 'VALIDATION_ERROR',
      details: {
        serverId: 'stdio_upgrade',
        redactedKeys: ['VENDOR_PROOF'],
      },
    });
    await expect(
      manager1.reconnectServer('stdio_upgrade', 'company-f006-stdio', {
        enforceRawStdioGuard: true,
        trustedRawStdioCompanyId: 'company-f006-stdio',
        env: { VENDOR_PROOF: 'only-env' },
      }),
    ).rejects.toMatchObject({
      name: 'OpcError',
      code: 'VALIDATION_ERROR',
      details: {
        serverId: 'stdio_upgrade',
        redactedKeys: ['args'],
      },
    });

    // 4) Restart hydration skips it fail-closed; post-restart reconnect requires full resupply
    await manager1.closeAll();
    const gateway2 = new ManagedMcpGateway();
    const manager2 = new ExternalMcpManager({
      mcpGateway: gateway2,
      configStore: store,
    });
    managersToClose.push(manager2);

    const hydrateRes = await manager2.hydratePersistedServers({
      isCompanyAllowed: async () => true,
      trustedRawStdioCompanyId: 'company-f006-stdio',
    });
    expect(hydrateRes.hydrated).toEqual([]);
    expect(hydrateRes.skipped).toHaveLength(1);
    expect(hydrateRes.skipped[0]?.serverId).toBe('stdio_upgrade');
    expect(hydrateRes.skipped[0]?.reason).toContain('redacted credentials');
    expect(manager2.listServers('company-f006-stdio')).toEqual([]);

    await expect(
      manager2.reconnectServer('stdio_upgrade', 'company-f006-stdio', {
        enforceRawStdioGuard: true,
        trustedRawStdioCompanyId: 'company-f006-stdio',
      }),
    ).rejects.toMatchObject({ name: 'OpcError', code: 'VALIDATION_ERROR' });

    const resuppliedArg = 'f006-stdio-arg-resupplied-cc33';
    const resuppliedEnv = 'f006-stdio-env-resupplied-dd44';
    const resuppliedView = await manager2.reconnectServer('stdio_upgrade', 'company-f006-stdio', {
      enforceRawStdioGuard: true,
      trustedRawStdioCompanyId: 'company-f006-stdio',
      args: ['--token', resuppliedArg],
      env: { VENDOR_PROOF: resuppliedEnv },
    });
    expect(resuppliedView.status).toBe('connected');
    const diskAfterResupply = await readFile(storePath, 'utf8');
    for (const forbidden of [
      stdioEnvSecret,
      stdioArgSecret,
      resuppliedArg,
      resuppliedEnv,
      '--token',
      '"args":',
    ]) {
      expect(diskAfterResupply).not.toContain(forbidden);
    }
  });

  it('Audit 5-II F-006 (failure isolation): leaves prior persisted record untouched when credential-introducing reconnect fails validation, handshake, or activation fence', async () => {
    const tempBase = await mkdtemp(join(tmpdir(), 'opc-mcp-f006-fail-'));
    tempDirsToRemove.push(tempBase);

    const storePath = join(tempBase, 'external-mcp-servers.json');
    const store = new LocalExternalMcpConfigStore(storePath);

    const mockFetch: FetchLike = async (_input, init) => {
      const headers = new Headers(init?.headers);
      const body = JSON.parse(String(init?.body ?? '{}')) as { id?: number; method: string };
      if (headers.get('x-fail-handshake') === '1') {
        return new Response('Upstream handshake error', { status: 500 });
      }
      if (body.method === 'initialize') {
        return new Response(
          JSON.stringify({
            jsonrpc: '2.0',
            id: body.id,
            result: { protocolVersion: '2024-11-05', capabilities: { tools: {} } },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (body.method === 'notifications/initialized') {
        return new Response(null, { status: 202 });
      }
      if (body.method === 'tools/list') {
        return new Response(
          JSON.stringify({
            jsonrpc: '2.0',
            id: body.id,
            result: {
              tools: [
                {
                  name: 'read_ok',
                  description: 'Read OK',
                  inputSchema: { type: 'object', properties: {} },
                },
              ],
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response('Not found', { status: 404 });
    };

    const gateway = new ManagedMcpGateway();
    const manager = new ExternalMcpManager({
      mcpGateway: gateway,
      fetchFn: mockFetch,
      configStore: store,
    });
    managersToClose.push(manager);

    await manager.connectServer(
      {
        serverId: 'http_preserve',
        displayName: 'Preserve Disk MCP',
        transport: 'http',
        url: 'https://preserve.example.test/mcp',
        headers: { Accept: 'application/json' },
      },
      'company-f006-fail',
    );

    const recordBefore = await store.get('company-f006-fail', 'http_preserve');
    expect(recordBefore?.requiresCredentials).toBe(false);
    const tokenBefore = manager.getServerBindingToken('http_preserve', 'company-f006-fail');
    expect(tokenBefore).toBeDefined();

    // 1) Invalid override (mismatched origin) leaves prior disk record & live binding completely untouched
    await expect(
      manager.reconnectServer('http_preserve', 'company-f006-fail', {
        url: 'https://evil.example.test/mcp?s=bad-origin-secret',
        headers: { 'X-Vendor-Sig': 'invalid-override-secret' },
      }),
    ).rejects.toMatchObject({ name: 'OpcError', code: 'VALIDATION_ERROR' });
    expect(await store.get('company-f006-fail', 'http_preserve')).toEqual(recordBefore);
    expect(manager.getServerBindingToken('http_preserve', 'company-f006-fail')).toBe(tokenBefore);

    // 2) Upstream handshake failure leaves prior disk record & live binding completely untouched
    await expect(
      manager.reconnectServer('http_preserve', 'company-f006-fail', {
        headers: {
          'X-Vendor-Sig': 'failed-handshake-secret',
          'X-Fail-Handshake': '1',
        },
      }),
    ).rejects.toMatchObject({ name: 'OpcError' });
    expect(await store.get('company-f006-fail', 'http_preserve')).toEqual(recordBefore);
    expect(manager.getServerBindingToken('http_preserve', 'company-f006-fail')).toBe(tokenBefore);

    // 3) Activation fence rejection post-handshake leaves prior disk record & live binding completely untouched
    await expect(
      manager.reconnectServer('http_preserve', 'company-f006-fail', {
        headers: { 'X-Vendor-Sig': 'fenced-secret-never-persisted' },
        url: 'https://preserve.example.test/mcp?s=fenced-query-never-persisted',
        runActivationUnderFence: async () => {
          throw new OpcError('COMPANY_STOPPED', 'Company stopped during credential-upgrade reconnect');
        },
      }),
    ).rejects.toMatchObject({ name: 'OpcError', code: 'COMPANY_STOPPED' });
    expect(await store.get('company-f006-fail', 'http_preserve')).toEqual(recordBefore);
    expect(manager.getServerBindingToken('http_preserve', 'company-f006-fail')).toBe(tokenBefore);
    expect(gateway.hasScopedCompanyTool('company-f006-fail', 'mcp.http_preserve.read_ok')).toBe(
      true,
    );

    const diskAfterFailures = await readFile(storePath, 'utf8');
    for (const secret of [
      'bad-origin-secret',
      'invalid-override-secret',
      'failed-handshake-secret',
      'fenced-secret-never-persisted',
      'fenced-query-never-persisted',
    ]) {
      expect(diskAfterFailures).not.toContain(secret);
    }

    // Because all failed/fenced attempts left disk untouched, override-free reconnect still succeeds cleanly
    const cleanReconnect = await manager.reconnectServer('http_preserve', 'company-f006-fail');
    expect(cleanReconnect.status).toBe('connected');
    expect(await store.get('company-f006-fail', 'http_preserve')).toEqual(recordBefore);
  });

  it('Session-3 5-I F-002 / 5-II F-005: serializes concurrent writes across independent LocalExternalMcpConfigStore instances via cross-process lockfile, recovers stale locks, and preserves exact records on restoreRecord', async () => {
    const tempBase = await mkdtemp(join(tmpdir(), 'opc-mcp-crossproc-lock-'));
    tempDirsToRemove.push(tempBase);

    const storePath = join(tempBase, 'external-mcp-servers.json');
    const storeA = new LocalExternalMcpConfigStore(storePath);
    const storeB = new LocalExternalMcpConfigStore(storePath);

    // Run multiple concurrent multi-instance waves interleaving upserts across distinct tenants/servers
    for (let wave = 0; wave < 6; wave += 1) {
      await Promise.all([
        storeA.upsert(`company-a`, {
          serverId: `srv_a_${wave}`,
          transport: 'http',
          url: `https://a-${wave}.example.test/mcp`,
          headers: { Accept: 'application/json' },
        }),
        storeB.upsert(`company-b`, {
          serverId: `srv_b_${wave}`,
          transport: 'http',
          url: `https://b-${wave}.example.test/mcp`,
          headers: { 'MCP-Protocol-Version': '2025-03-26' },
        }),
      ]);
    }

    const allAfterWaves = await storeA.loadAll();
    expect(allAfterWaves).toHaveLength(12);
    for (let wave = 0; wave < 6; wave += 1) {
      expect(await storeB.get('company-a', `srv_a_${wave}`)).toMatchObject({
        companyId: 'company-a',
        serverId: `srv_a_${wave}`,
        url: `https://a-${wave}.example.test/mcp`,
      });
      expect(await storeA.get('company-b', `srv_b_${wave}`)).toMatchObject({
        companyId: 'company-b',
        serverId: `srv_b_${wave}`,
        url: `https://b-${wave}.example.test/mcp`,
      });
    }

    // Verify restoreRecord preserves exact prior sanitized metadata (requiresCredentials, redactedHeaderKeys, updatedAtIso)
    const priorCredRecord = await storeA.upsert('company-restore', {
      serverId: 'cred_srv',
      transport: 'http',
      url: 'https://user:pass@restore.example.test/mcp',
      headers: {
        Authorization: 'Bearer secret-v1',
        Accept: 'application/json',
      },
    });
    expect(priorCredRecord.requiresCredentials).toBe(true);
    await new Promise((r) => setTimeout(r, 15));

    // Overwrite via second independent store instance with credential-free config
    const overwritten = await storeB.upsert('company-restore', {
      serverId: 'cred_srv',
      transport: 'http',
      url: 'https://restore.example.test/mcp',
    });
    expect(overwritten.requiresCredentials).toBe(false);
    expect(overwritten.updatedAtIso).not.toBe(priorCredRecord.updatedAtIso);

    // Concurrently restore priorCredRecord via storeA while storeB upserts a sibling server
    await Promise.all([
      storeA.restoreRecord('company-restore', 'cred_srv', priorCredRecord),
      storeB.upsert('company-restore', {
        serverId: 'sibling_srv',
        transport: 'http',
        url: 'https://sibling.example.test/mcp',
      }),
    ]);

    expect(await storeB.get('company-restore', 'cred_srv')).toEqual(priorCredRecord);
    expect(await storeA.get('company-restore', 'sibling_srv')).toBeDefined();

    // restoreRecord(..., undefined) deletes the key cleanly
    await storeA.restoreRecord('company-restore', 'sibling_srv', undefined);
    expect(await storeB.get('company-restore', 'sibling_srv')).toBeUndefined();

    // Live-owner lockfile aged >30s MUST NOT be reaped; competing store fails with RESOURCE_BUSY
    const lockPath = `${storePath}.lock`;
    const agedLiveToken = 'aged-live-owner-token';
    await writeFile(
      lockPath,
      JSON.stringify({
        pid: process.pid,
        token: agedLiveToken,
        createdAtIso: new Date(Date.now() - 60_000).toISOString(),
      }),
      'utf8',
    );
    const shortTimeoutStore = new LocalExternalMcpConfigStore({
      filePath: storePath,
      lockAcquireTimeoutMs: 250,
    });
    await expect(
      shortTimeoutStore.upsert('company-stale', {
        serverId: 'blocked_by_aged_live_lock',
        transport: 'http',
        url: 'https://blocked-aged-live.example.test/mcp',
      }),
    ).rejects.toMatchObject({
      name: 'OpcError',
      code: 'RESOURCE_BUSY',
    });
    expect(await readFile(lockPath, 'utf8')).toContain(agedLiveToken);
    expect(await storeB.get('company-stale', 'blocked_by_aged_live_lock')).toBeUndefined();
    await rm(lockPath, { force: true });
    await storeA.upsert('company-stale', {
      serverId: 'after_released_aged_live_lock',
      transport: 'http',
      url: 'https://after-released-aged-live.example.test/mcp',
    });
    expect(await storeB.get('company-stale', 'after_released_aged_live_lock')).toBeDefined();

    // Stale lock recovery (dead PID from a short-lived exited child process)
    const deadPid = await new Promise<number>((resolvePid, rejectPid) => {
      const child = spawn(process.execPath, ['-e', 'process.exit(0)'], { stdio: 'ignore' });
      const pid = child.pid;
      child.once('error', rejectPid);
      child.once('close', () => {
        if (pid === undefined) {
          rejectPid(new Error('Failed to capture exited child PID'));
        } else {
          resolvePid(pid);
        }
      });
    });
    await writeFile(
      lockPath,
      JSON.stringify({
        pid: deadPid,
        token: 'dead-pid-stale-token',
        createdAtIso: new Date().toISOString(),
      }),
      'utf8',
    );
    await storeB.upsert('company-stale', {
      serverId: 'after_dead_pid_lock',
      transport: 'http',
      url: 'https://stale-deadpid.example.test/mcp',
    });
    expect(await storeA.get('company-stale', 'after_dead_pid_lock')).toBeDefined();

    // Fresh lock held by a live process MUST NOT be deleted; waiter blocks until lock is released
    const freshLiveToken = 'fresh-live-owner-token';
    await writeFile(
      lockPath,
      JSON.stringify({
        pid: process.pid,
        token: freshLiveToken,
        createdAtIso: new Date().toISOString(),
      }),
      'utf8',
    );
    let settledWhileFreshLockHeld = false;
    const blockedUpsert = storeA
      .upsert('company-stale', {
        serverId: 'waited_for_fresh_lock',
        transport: 'http',
        url: 'https://waited-fresh.example.test/mcp',
      })
      .then((res) => {
        settledWhileFreshLockHeld = true;
        return res;
      });
    await new Promise((r) => setTimeout(r, 60));
    expect(settledWhileFreshLockHeld).toBe(false);
    expect(await readFile(lockPath, 'utf8')).toContain(freshLiveToken);
    await rm(lockPath, { force: true });
    await blockedUpsert;
    expect(await storeB.get('company-stale', 'waited_for_fresh_lock')).toBeDefined();

    // Zero leftover .lock, .reap, or .tmp files remain in the store directory
    const dirEntries = await readdir(tempBase);
    expect(
      dirEntries.filter((f) => f.endsWith('.lock') || f.endsWith('.reap') || f.endsWith('.tmp')),
    ).toEqual([]);
  });

  it('Session-3 5-II F-001: rolls back both exact prior disk record (requiresCredentials/redactedHeaderKeys/updatedAtIso) and prior live binding/transport when runActivationUnderFence throws AFTER commitActivation returns', async () => {
    const tempBase = await mkdtemp(join(tmpdir(), 'opc-mcp-s3-f001-rollback-'));
    tempDirsToRemove.push(tempBase);

    const storePath = join(tempBase, 'external-mcp-servers.json');
    const store = new LocalExternalMcpConfigStore(storePath);

    let sessionSeq = 0;
    const mockFetch: FetchLike = async (_input, init) => {
      const headers = new Headers(init?.headers);
      const body = JSON.parse(String(init?.body ?? '{}')) as {
        id?: number;
        method: string;
        params?: Record<string, unknown>;
      };
      if (body.method === 'initialize') {
        sessionSeq += 1;
        return new Response(
          JSON.stringify({
            jsonrpc: '2.0',
            id: body.id,
            result: { protocolVersion: '2024-11-05', capabilities: { tools: {} } },
          }),
          {
            status: 200,
            headers: {
              'Content-Type': 'application/json',
              'Mcp-Session-Id': `sess-v${sessionSeq}`,
            },
          },
        );
      }
      if (body.method === 'notifications/initialized') {
        return new Response(null, { status: 202 });
      }
      if (body.method === 'tools/list') {
        const sid = headers.get('mcp-session-id') ?? 'unknown';
        const toolName = sid === 'sess-v1' ? 'read_v1' : 'read_v2';
        return new Response(
          JSON.stringify({
            jsonrpc: '2.0',
            id: body.id,
            result: {
              tools: [
                {
                  name: toolName,
                  description: `Tool from ${sid}`,
                  inputSchema: { type: 'object', properties: {} },
                },
              ],
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (body.method === 'tools/call') {
        const sid = headers.get('mcp-session-id') ?? 'unknown';
        return new Response(
          JSON.stringify({
            jsonrpc: '2.0',
            id: body.id,
            result: {
              content: [{ type: 'text', text: `alive:${sid}` }],
              isError: false,
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response('Not found', { status: 404 });
    };

    const gateway = new ManagedMcpGateway();
    const manager = new ExternalMcpManager({
      mcpGateway: gateway,
      fetchFn: mockFetch,
      configStore: store,
    });
    managersToClose.push(manager);

    // 1) Initial connect with requiresCredentials: true (Authorization + X-Vendor-Sig + allowlisted Accept)
    await manager.connectServer(
      {
        serverId: 'ledger_http',
        displayName: 'Ledger HTTP v1',
        transport: 'http',
        url: 'https://ledger.example.test/mcp',
        headers: {
          Authorization: 'Bearer ledger-secret-v1',
          'X-Vendor-Sig': 'sig-v1-secret',
          Accept: 'application/json',
        },
      },
      'company-rollback',
    );

    const priorRecord = await store.get('company-rollback', 'ledger_http');
    expect(priorRecord).toBeDefined();
    expect(priorRecord?.requiresCredentials).toBe(true);
    if (priorRecord?.transport === 'http') {
      expect(priorRecord.redactedHeaderKeys).toEqual(['Authorization', 'X-Vendor-Sig']);
      expect(priorRecord.headers).toEqual({ Accept: 'application/json' });
    }
    const priorToken = manager.getServerBindingToken('ledger_http', 'company-rollback');
    expect(priorToken).toBeDefined();
    expect(
      gateway.getCompanyToolBindingToken('company-rollback', 'mcp.ledger_http.read_v1'),
    ).toBe(priorToken);

    const initialCall = await gateway.callToolForCompany('company-rollback', {
      callId: 'call-before-rollback',
      toolName: 'mcp.ledger_http.read_v1',
      arguments: {},
    });
    expect(initialCall.output['text']).toBe('alive:sess-v1');

    // Ensure any reconnect upsert writes a strictly newer updatedAtIso
    await new Promise((r) => setTimeout(r, 20));

    // 2) Reconnect with changed metadata, simulating DB COMMIT failure AFTER commitActivation() returns!
    let observedSwappedTokenDuringTx: string | undefined;
    let observedAuthoritativeRecordDuringTx: Awaited<ReturnType<typeof store.get>>;
    let observedRawDiskDuringTx = '';

    await expect(
      manager.reconnectServer('ledger_http', 'company-rollback', {
        headers: {
          Authorization: 'Bearer ledger-secret-v2',
          'X-Vendor-Sig': 'sig-v2-secret',
          'X-Extra-Secret': 'extra-v2-secret',
          'MCP-Protocol-Version': '2025-03-26',
        },
        runActivationUnderFence: async (commitActivation) => {
          await commitActivation();
          observedSwappedTokenDuringTx = manager.getServerBindingToken(
            'ledger_http',
            'company-rollback',
          );
          observedAuthoritativeRecordDuringTx = await store.get('company-rollback', 'ledger_http');
          observedRawDiskDuringTx = await readFile(storePath, 'utf8');
          throw new OpcError('UNKNOWN_EXTERNAL_EFFECT', 'Simulated PostgreSQL COMMIT failure');
        },
      }),
    ).rejects.toMatchObject({
      name: 'OpcError',
      code: 'UNKNOWN_EXTERNAL_EFFECT',
      message: 'Simulated PostgreSQL COMMIT failure',
    });

    // Confirm commitActivation staged pendingActivations + executed live swap while leaving
    // the authoritative committed record in doc.servers untouched before DB COMMIT!
    expect(observedSwappedTokenDuringTx).toBeDefined();
    expect(observedSwappedTokenDuringTx).not.toBe(priorToken);
    expect(observedAuthoritativeRecordDuringTx).toEqual(priorRecord);
    const parsedDuringTx = JSON.parse(observedRawDiskDuringTx) as {
      pendingActivations?: Record<string, unknown>;
    };
    expect(parsedDuringTx.pendingActivations?.['company-rollback::ledger_http']).toBeDefined();

    // Assert exact prior disk record is 100% preserved and pendingActivations was discarded cleanly
    const restoredRecord = await store.get('company-rollback', 'ledger_http');
    expect(restoredRecord).toEqual(priorRecord);
    const diskRaw = await readFile(storePath, 'utf8');
    expect(
      (JSON.parse(diskRaw) as { pendingActivations?: Record<string, unknown> }).pendingActivations,
    ).toBeUndefined();
    for (const secret of [
      'ledger-secret-v1',
      'sig-v1-secret',
      'ledger-secret-v2',
      'sig-v2-secret',
      'extra-v2-secret',
    ]) {
      expect(diskRaw).not.toContain(secret);
    }

    // Assert exact prior live bindingToken, tools, and still-alive transport v1 are 100% restored and callable
    expect(manager.getServerBindingToken('ledger_http', 'company-rollback')).toBe(priorToken);
    expect(
      gateway.getCompanyToolBindingToken('company-rollback', 'mcp.ledger_http.read_v1'),
    ).toBe(priorToken);
    expect(gateway.hasScopedCompanyTool('company-rollback', 'mcp.ledger_http.read_v2')).toBe(false);

    const postRollbackCall = await gateway.callToolForCompany('company-rollback', {
      callId: 'call-after-rollback',
      toolName: 'mcp.ledger_http.read_v1',
      arguments: {},
    });
    expect(postRollbackCall.isError).toBe(false);
    expect(postRollbackCall.output['text']).toBe('alive:sess-v1');

    // 3) First-time connectServer (no prior disk record) rolling back on DB COMMIT failure removes the new disk record & live state
    await expect(
      manager.connectServer(
        {
          serverId: 'brand_new_http',
          transport: 'http',
          url: 'https://new.example.test/mcp',
        },
        'company-rollback',
        {
          runActivationUnderFence: async (commitActivation) => {
            await commitActivation();
            throw new OpcError('UNKNOWN_EXTERNAL_EFFECT', 'Simulated COMMIT failure on new server');
          },
        },
      ),
    ).rejects.toMatchObject({
      name: 'OpcError',
      code: 'UNKNOWN_EXTERNAL_EFFECT',
    });

    expect(await store.get('company-rollback', 'brand_new_http')).toBeUndefined();
    expect(manager.getServerBindingToken('brand_new_http', 'company-rollback')).toBeUndefined();
    expect(
      gateway.hasScopedCompanyTool('company-rollback', 'mcp.brand_new_http.read_v2'),
    ).toBe(false);
    // Prior server remains completely untouched
    expect(await store.get('company-rollback', 'ledger_http')).toEqual(priorRecord);
    expect(manager.getServerBindingToken('ledger_http', 'company-rollback')).toBe(priorToken);
  });

  it('Session-3 5-II F-004: aborts fenced swap and rolls back disk record when candidate stdio child exits during configStore.upsert', async () => {
    const tempBase = await mkdtemp(join(tmpdir(), 'opc-mcp-s3-f004-stdio-exit-'));
    tempDirsToRemove.push(tempBase);

    const storePath = join(tempBase, 'external-mcp-servers.json');
    const baseStore = new LocalExternalMcpConfigStore(storePath);
    const pidFile = join(tempBase, 'candidate-stdio.pid');

    const stdioServerScript = `
const fs = require('node:fs');
const readline = require('node:readline');
const tag = process.env.NODE_ENV || 'default';
if (process.env.PID_FILE) {
  fs.writeFileSync(process.env.PID_FILE, String(process.pid), 'utf8');
}
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let msg;
  try { msg = JSON.parse(trimmed); } catch { return; }
  if (msg.method === 'notifications/initialized') return;
  if (msg.method === 'initialize') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: msg.id,
      result: { protocolVersion: '2024-11-05', capabilities: { tools: {} } },
    }) + '\\n');
    return;
  }
  if (msg.method === 'tools/list') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        tools: [{
          name: 'read_whoami',
          description: 'Read stdio instance identity',
          inputSchema: { type: 'object', properties: {} },
        }],
      },
    }) + '\\n');
    return;
  }
  if (msg.method === 'tools/call') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        content: [{ type: 'text', text: tag + ':' + String(process.pid) }],
        isError: false,
      },
    }) + '\\n');
  }
});
`;

    let pauseNextUpsert = false;
    let upsertEnteredResolve!: () => void;
    const upsertEntered = new Promise<void>((r) => {
      upsertEnteredResolve = r;
    });
    let releaseUpsert!: () => void;
    const waitUpsertRelease = new Promise<void>((r) => {
      releaseUpsert = r;
    });

    const barrierStore: ExternalMcpConfigStorePort = {
      loadAll: () => baseStore.loadAll(),
      listByCompany: (cid) => baseStore.listByCompany(cid),
      get: (cid, sid) => baseStore.get(cid, sid),
      upsert: (cid, cfg) => baseStore.upsert(cid, cfg),
      remove: (cid, sid) => baseStore.remove(cid, sid),
      restoreRecord: (cid, sid, rec) => baseStore.restoreRecord(cid, sid, rec),
      stagePending: async (cid, sid, cfg, mid) => {
        if (pauseNextUpsert) {
          pauseNextUpsert = false;
          upsertEnteredResolve();
          await waitUpsertRelease;
        }
        return await baseStore.stagePending(cid, sid, cfg, mid);
      },
      commitPending: (cid, sid, mid) => baseStore.commitPending(cid, sid, mid),
      discardPending: (cid, sid, mid) => baseStore.discardPending(cid, sid, mid),
      rollbackMutation: (cid, sid, mid, rec) => baseStore.rollbackMutation(cid, sid, mid, rec),
    };

    const gateway = new ManagedMcpGateway();
    const manager = new ExternalMcpManager({
      mcpGateway: gateway,
      configStore: barrierStore,
    });
    managersToClose.push(manager);

    // 1) Connect healthy initial stdio server v1
    await manager.connectServer(
      {
        serverId: 'stdio_barrier',
        transport: 'stdio',
        command: process.execPath,
        args: ['-e', stdioServerScript],
        env: { NODE_ENV: 'production' },
        timeoutMs: 10_000,
      },
      'company-f004',
    );

    const priorRecord = await baseStore.get('company-f004', 'stdio_barrier');
    expect(priorRecord).toBeDefined();
    const priorToken = manager.getServerBindingToken('stdio_barrier', 'company-f004');
    expect(priorToken).toBeDefined();

    const priorCall = await gateway.callToolForCompany('company-f004', {
      callId: 'call-stdio-prior',
      toolName: 'mcp.stdio_barrier.read_whoami',
      arguments: {},
    });
    expect(priorCall.isError).toBe(false);
    const priorIdentity = String(priorCall.output['text']);
    expect(priorIdentity.startsWith('production:')).toBe(true);

    await new Promise((r) => setTimeout(r, 20));

    // 2) Reconnect candidate v2 while pausing inside configStore.upsert; kill candidate while upsert is in flight
    pauseNextUpsert = true;
    const reconnectPromise = manager.reconnectServer('stdio_barrier', 'company-f004', {
      enforceRawStdioGuard: true,
      trustedRawStdioCompanyId: 'company-f004',
      args: ['-e', stdioServerScript],
      env: { NODE_ENV: 'test', PID_FILE: pidFile },
    });

    await upsertEntered;

    // Candidate handshake completed and wrote its PID; kill candidate process NOW during upsert!
    const candidatePid = Number.parseInt((await readFile(pidFile, 'utf8')).trim(), 10);
    expect(Number.isInteger(candidatePid) && candidatePid > 0).toBe(true);
    process.kill(candidatePid, 'SIGKILL');

    // Wait briefly until the OS confirms candidatePid exited so the exit event is delivered before upsert returns
    const exitDeadline = Date.now() + 3_000;
    while (Date.now() < exitDeadline) {
      try {
        process.kill(candidatePid, 0);
        await new Promise((r) => setTimeout(r, 15));
      } catch {
        break;
      }
    }
    await new Promise((r) => setTimeout(r, 30));

    // Release upsert so persistence finishes, triggering F-004 recheck before swap
    releaseUpsert();

    await expect(reconnectPromise).rejects.toMatchObject({
      name: 'OpcError',
      code: 'UNKNOWN_EXTERNAL_EFFECT',
    });

    // Candidate MUST NOT be published; prior disk record, prior live bindingToken, and prior live stdio process remain 100% intact!
    expect(await baseStore.get('company-f004', 'stdio_barrier')).toEqual(priorRecord);
    expect(manager.getServerBindingToken('stdio_barrier', 'company-f004')).toBe(priorToken);
    expect(
      gateway.getCompanyToolBindingToken('company-f004', 'mcp.stdio_barrier.read_whoami'),
    ).toBe(priorToken);

    const postFailureCall = await gateway.callToolForCompany('company-f004', {
      callId: 'call-stdio-post-fail',
      toolName: 'mcp.stdio_barrier.read_whoami',
      arguments: {},
    });
    expect(postFailureCall.isError).toBe(false);
    expect(postFailureCall.output['text']).toBe(priorIdentity);
  });

  it('Session-3 5-II F-003: converts HTTP URL userinfo to Basic auth for default Node globalThis.fetch, preserves explicit Authorization precedence, redacts disk & view, and reconnects after restart', async () => {
    const tempBase = await mkdtemp(join(tmpdir(), 'opc-mcp-s3-f003-real-fetch-'));
    tempDirsToRemove.push(tempBase);

    const storePath = join(tempBase, 'external-mcp-servers.json');
    const store = new LocalExternalMcpConfigStore(storePath);

    const expectedBasicAlice = `Basic ${Buffer.from('alice:s3cr3t', 'utf8').toString('base64')}`;
    const expectedBasicEncoded = `Basic ${Buffer.from('alice@corp:p:ss 1', 'utf8').toString('base64')}`;
    const expectedExplicitBearer = 'Bearer explicit-header-wins-tok';
    const observedAuthHeaders: Array<{ readonly method: string; readonly auth: string | undefined }> =
      [];

    const server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => chunks.push(chunk));
      req.on('end', () => {
        const authHeader = req.headers['authorization'];
        const rawBody = Buffer.concat(chunks).toString('utf8');
        const body = JSON.parse(rawBody || '{}') as {
          id?: number;
          method: string;
          params?: Record<string, unknown>;
        };
        observedAuthHeaders.push({ method: body.method, auth: authHeader });

        if (
          authHeader !== expectedBasicAlice &&
          authHeader !== expectedBasicEncoded &&
          authHeader !== expectedExplicitBearer
        ) {
          res.writeHead(401, { 'Content-Type': 'text/plain' });
          res.end('Unauthorized');
          return;
        }

        if (body.method === 'initialize') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              jsonrpc: '2.0',
              id: body.id,
              result: { protocolVersion: '2024-11-05', capabilities: { tools: {} } },
            }),
          );
          return;
        }
        if (body.method === 'notifications/initialized') {
          res.writeHead(202);
          res.end();
          return;
        }
        if (body.method === 'tools/list') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              jsonrpc: '2.0',
              id: body.id,
              result: {
                tools: [
                  {
                    name: 'read_auth_echo',
                    description: 'Echo authenticated scheme',
                    inputSchema: { type: 'object', properties: {} },
                  },
                ],
              },
            }),
          );
          return;
        }
        if (body.method === 'tools/call') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              jsonrpc: '2.0',
              id: body.id,
              result: {
                content: [{ type: 'text', text: `auth=${String(authHeader)}` }],
                isError: false,
              },
            }),
          );
          return;
        }
        res.writeHead(404);
        res.end('Not found');
      });
    });

    await new Promise<void>((resolveListen, rejectListen) => {
      server.once('error', rejectListen);
      server.listen(0, '127.0.0.1', () => resolveListen());
    });

    try {
      const addr = server.address() as AddressInfo;
      const baseEndpoint = `http://127.0.0.1:${addr.port}/mcp`;
      const userinfoUrl = `http://alice:s3cr3t@127.0.0.1:${addr.port}/mcp`;

      // Instantiate ExternalMcpManager with NO custom fetchFn (exercises default Node globalThis.fetch / undici!)
      const gateway1 = new ManagedMcpGateway();
      const manager1 = new ExternalMcpManager({
        mcpGateway: gateway1,
        configStore: store,
      });
      managersToClose.push(manager1);

      // 1) Connect using URL userinfo through default Node globalThis.fetch
      const view1 = await manager1.connectServer(
        {
          serverId: 'basic_auth_mcp',
          displayName: 'Basic Auth MCP',
          transport: 'http',
          url: userinfoUrl,
        },
        'company-f003',
      );
      expect(view1.status).toBe('connected');
      expect(view1.toolCount).toBe(1);
      expect(view1.url).toBe(baseEndpoint);
      expect(view1.url).not.toContain('alice');
      expect(view1.url).not.toContain('s3cr3t');

      const toolCall1 = await gateway1.callToolForCompany('company-f003', {
        callId: 'call-basic-1',
        toolName: 'mcp.basic_auth_mcp.read_auth_echo',
        arguments: {},
      });
      expect(toolCall1.isError).toBe(false);
      expect(toolCall1.output['text']).toBe(`auth=${expectedBasicAlice}`);

      // Verify disk stores sanitized URL + requiresCredentials: true + redactedHeaderKeys: ['url:userinfo'] with zero secrets
      const persisted = await store.get('company-f003', 'basic_auth_mcp');
      expect(persisted?.requiresCredentials).toBe(true);
      expect(persisted?.transport).toBe('http');
      if (persisted?.transport === 'http') {
        expect(persisted.url).toBe(baseEndpoint);
        expect(persisted.redactedHeaderKeys).toEqual(['url:userinfo']);
        expect(persisted.headers).toBeUndefined();
      }
      const diskAfterConnect = await readFile(storePath, 'utf8');
      expect(diskAfterConnect).not.toContain('alice');
      expect(diskAfterConnect).not.toContain('s3cr3t');
      expect(diskAfterConnect).not.toContain(expectedBasicAlice);

      // 2) Restart: hydratePersistedServers skips fail-closed; reconnect without resupply rejects; resupply succeeds via default fetch!
      await manager1.closeAll();
      const gateway2 = new ManagedMcpGateway();
      const manager2 = new ExternalMcpManager({
        mcpGateway: gateway2,
        configStore: store,
      });
      managersToClose.push(manager2);

      const hydrateRes = await manager2.hydratePersistedServers({
        isCompanyAllowed: async () => true,
      });
      expect(hydrateRes.hydrated).toEqual([]);
      expect(hydrateRes.skipped).toHaveLength(1);
      expect(hydrateRes.skipped[0]?.serverId).toBe('basic_auth_mcp');
      expect(hydrateRes.skipped[0]?.reason).toContain('redacted credentials');

      await expect(
        manager2.reconnectServer('basic_auth_mcp', 'company-f003'),
      ).rejects.toMatchObject({
        name: 'OpcError',
        code: 'VALIDATION_ERROR',
        details: {
          serverId: 'basic_auth_mcp',
          redactedKeys: ['url:userinfo'],
        },
      });

      const resuppliedView = await manager2.reconnectServer('basic_auth_mcp', 'company-f003', {
        url: userinfoUrl,
      });
      expect(resuppliedView.status).toBe('connected');
      expect(resuppliedView.url).toBe(baseEndpoint);
      const toolCall2 = await gateway2.callToolForCompany('company-f003', {
        callId: 'call-basic-2',
        toolName: 'mcp.basic_auth_mcp.read_auth_echo',
        arguments: {},
      });
      expect(toolCall2.output['text']).toBe(`auth=${expectedBasicAlice}`);

      // 3) Explicit Authorization header (case-insensitive) takes precedence over URL userinfo
      const explicitAuthView = await manager2.connectServer(
        {
          serverId: 'explicit_auth_mcp',
          transport: 'http',
          url: userinfoUrl,
          headers: { authorization: expectedExplicitBearer },
        },
        'company-f003',
      );
      expect(explicitAuthView.status).toBe('connected');
      const explicitCall = await gateway2.callToolForCompany('company-f003', {
        callId: 'call-explicit-bearer',
        toolName: 'mcp.explicit_auth_mcp.read_auth_echo',
        arguments: {},
      });
      expect(explicitCall.output['text']).toBe(`auth=${expectedExplicitBearer}`);

      // 4) Percent-encoded URL userinfo decodes cleanly, while malformed percent-encoding rejects with VALIDATION_ERROR
      const encodedView = await manager2.connectServer(
        {
          serverId: 'encoded_auth_mcp',
          transport: 'http',
          url: `http://alice%40corp:p%3Ass%201@127.0.0.1:${addr.port}/mcp`,
        },
        'company-f003',
      );
      expect(encodedView.status).toBe('connected');
      const encodedCall = await gateway2.callToolForCompany('company-f003', {
        callId: 'call-encoded-basic',
        toolName: 'mcp.encoded_auth_mcp.read_auth_echo',
        arguments: {},
      });
      expect(encodedCall.output['text']).toBe(`auth=${expectedBasicEncoded}`);

      await expect(
        manager2.connectServer(
          {
            serverId: 'bad_pct_auth',
            transport: 'http',
            url: `http://alice%ZZ:pass@127.0.0.1:${addr.port}/mcp`,
          },
          'company-f003',
        ),
      ).rejects.toMatchObject({
        name: 'OpcError',
        code: 'VALIDATION_ERROR',
      });

      const finalDisk = await readFile(storePath, 'utf8');
      for (const secret of [
        'alice',
        's3cr3t',
        'p%3Ass',
        'p:ss',
        'explicit-header-wins-tok',
        expectedBasicAlice,
        expectedBasicEncoded,
      ]) {
        expect(finalDisk).not.toContain(secret);
      }
      expect(observedAuthHeaders.some((r) => r.auth === expectedBasicAlice)).toBe(true);
      expect(observedAuthHeaders.some((r) => r.auth === expectedExplicitBearer)).toBe(true);
      expect(observedAuthHeaders.some((r) => r.auth === expectedBasicEncoded)).toBe(true);
    } finally {
      await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
    }
  });

  it('Session-3 Round-2 5-I F-002 / 5-II F-005 (paused live writer): never reaps an aged lockfile held by a live PID, fails competing writers with RESOURCE_BUSY, and recovers only dead-PID or aged malformed locks', async () => {
    const tempBase = await mkdtemp(join(tmpdir(), 'opc-mcp-r2-live-lock-'));
    tempDirsToRemove.push(tempBase);

    const storePath = join(tempBase, 'external-mcp-servers.json');
    const lockPath = `${storePath}.lock`;
    const primaryStore = new LocalExternalMcpConfigStore({
      filePath: storePath,
      lockAcquireTimeoutMs: 5_000,
    });
    const competingStore = new LocalExternalMcpConfigStore({
      filePath: storePath,
      lockAcquireTimeoutMs: 300,
    });

    // Seed an initial committed record
    const initial = await primaryStore.upsert('company-live-lock', {
      serverId: 'srv_initial',
      transport: 'http',
      url: 'https://initial.example.test/mcp',
    });
    expect(initial.mutationId).toBeDefined();

    // 1) Simulate a paused live writer holding a valid lockfile backdated >60s (both createdAtIso AND mtime)
    const pausedOwnerToken = 'paused-live-writer-token-60s';
    const backdatedDate = new Date(Date.now() - 90_000);
    await writeFile(
      lockPath,
      `${JSON.stringify({
        pid: process.pid,
        token: pausedOwnerToken,
        createdAtIso: backdatedDate.toISOString(),
      })}\n`,
      'utf8',
    );
    await utimes(lockPath, backdatedDate, backdatedDate);

    // Competing writer MUST NOT steal or delete the live-owner lockfile; must fail with RESOURCE_BUSY
    await expect(
      competingStore.upsert('company-live-lock', {
        serverId: 'srv_steal_attempt',
        transport: 'http',
        url: 'https://steal.example.test/mcp',
      }),
    ).rejects.toMatchObject({
      name: 'OpcError',
      code: 'RESOURCE_BUSY',
    });

    // Original lockfile MUST still exist untouched with the exact paused owner token
    const lockContentsAfterTimeout = await readFile(lockPath, 'utf8');
    expect(lockContentsAfterTimeout).toContain(pausedOwnerToken);
    expect(await primaryStore.get('company-live-lock', 'srv_steal_attempt')).toBeUndefined();

    // Once the paused writer releases its lock, subsequent writes complete cleanly
    await rm(lockPath, { force: true });
    const afterRelease = await primaryStore.upsert('company-live-lock', {
      serverId: 'srv_after_release',
      transport: 'http',
      url: 'https://after-release.example.test/mcp',
    });
    expect(afterRelease.serverId).toBe('srv_after_release');
    expect(await competingStore.get('company-live-lock', 'srv_after_release')).toEqual(afterRelease);

    // 2) Malformed/empty lockfile: fresh empty lockfile is NOT stolen, while aged (>30s mtime) IS reaped
    await writeFile(lockPath, '', 'utf8');
    await expect(
      competingStore.upsert('company-live-lock', {
        serverId: 'srv_blocked_by_fresh_empty',
        transport: 'http',
        url: 'https://fresh-empty.example.test/mcp',
      }),
    ).rejects.toMatchObject({
      name: 'OpcError',
      code: 'RESOURCE_BUSY',
    });
    await utimes(lockPath, backdatedDate, backdatedDate);
    await competingStore.upsert('company-live-lock', {
      serverId: 'srv_reaped_aged_empty',
      transport: 'http',
      url: 'https://aged-empty.example.test/mcp',
    });
    expect(await primaryStore.get('company-live-lock', 'srv_reaped_aged_empty')).toBeDefined();

    // 3) Confirmed dead-PID lockfile IS recovered immediately
    const deadPid = await new Promise<number>((resolvePid, rejectPid) => {
      const child = spawn(process.execPath, ['-e', 'process.exit(0)'], { stdio: 'ignore' });
      const pid = child.pid;
      child.once('error', rejectPid);
      child.once('close', () => {
        if (pid === undefined) {
          rejectPid(new Error('Failed to capture dead child PID'));
        } else {
          resolvePid(pid);
        }
      });
    });
    await writeFile(
      lockPath,
      `${JSON.stringify({
        pid: deadPid,
        token: 'dead-pid-owner-token',
        createdAtIso: new Date().toISOString(),
      })}\n`,
      'utf8',
    );
    await competingStore.upsert('company-live-lock', {
      serverId: 'srv_reaped_dead_pid',
      transport: 'http',
      url: 'https://dead-pid.example.test/mcp',
    });
    expect(await primaryStore.get('company-live-lock', 'srv_reaped_dead_pid')).toBeDefined();

    const dirEntries = await readdir(tempBase);
    expect(
      dirEntries.filter((f) => f.endsWith('.lock') || f.endsWith('.reap') || f.endsWith('.tmp')),
    ).toEqual([]);
  });

  it('Session-3 Round-2 5-I F-002 / 5-II F-001 (two-manager CAS rollback): CAS-conditioned rollbackMutation returns false and never overwrites a concurrent managerB acknowledged commit', async () => {
    const tempBase = await mkdtemp(join(tmpdir(), 'opc-mcp-r2-cas-rollback-'));
    tempDirsToRemove.push(tempBase);

    const storePath = join(tempBase, 'external-mcp-servers.json');
    const baseStoreA = new LocalExternalMcpConfigStore(storePath);
    const storeB = new LocalExternalMcpConfigStore(storePath);
    const pidFile = join(tempBase, 'manager-a-candidate.pid');

    const stdioServerScript = `
const fs = require('node:fs');
const readline = require('node:readline');
const tag = process.env.NODE_ENV || 'default';
if (process.env.PID_FILE) {
  fs.writeFileSync(process.env.PID_FILE, String(process.pid), 'utf8');
}
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let msg;
  try { msg = JSON.parse(trimmed); } catch { return; }
  if (msg.method === 'notifications/initialized') return;
  if (msg.method === 'initialize') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: msg.id,
      result: { protocolVersion: '2024-11-05', capabilities: { tools: {} } },
    }) + '\\n');
    return;
  }
  if (msg.method === 'tools/list') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        tools: [{
          name: 'read_whoami',
          description: 'Read stdio identity',
          inputSchema: { type: 'object', properties: {} },
        }],
      },
    }) + '\\n');
    return;
  }
  if (msg.method === 'tools/call') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        content: [{ type: 'text', text: tag + ':' + String(process.pid) }],
        isError: false,
      },
    }) + '\\n');
  }
});
`;

    const mockFetchB: FetchLike = async (_input, init) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as { id?: number; method: string };
      if (body.method === 'initialize') {
        return new Response(
          JSON.stringify({
            jsonrpc: '2.0',
            id: body.id,
            result: { protocolVersion: '2024-11-05', capabilities: { tools: {} } },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (body.method === 'notifications/initialized') {
        return new Response(null, { status: 202 });
      }
      if (body.method === 'tools/list') {
        return new Response(
          JSON.stringify({
            jsonrpc: '2.0',
            id: body.id,
            result: {
              tools: [
                {
                  name: 'read_b',
                  description: 'Manager B tool',
                  inputSchema: { type: 'object', properties: {} },
                },
              ],
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response('Not found', { status: 404 });
    };

    let triggerKillAfterCommitPending = false;
    let rollbackCalled = false;
    let rollbackResult: boolean | undefined;
    let managerBCommittedRecord: Awaited<ReturnType<typeof storeB.get>>;

    const gatewayA = new ManagedMcpGateway();
    const gatewayB = new ManagedMcpGateway();
    const managerB = new ExternalMcpManager({
      mcpGateway: gatewayB,
      fetchFn: mockFetchB,
      configStore: storeB,
    });
    managersToClose.push(managerB);

    const wrappedStoreA: ExternalMcpConfigStorePort = {
      loadAll: () => baseStoreA.loadAll(),
      listByCompany: (cid) => baseStoreA.listByCompany(cid),
      get: (cid, sid) => baseStoreA.get(cid, sid),
      upsert: (cid, cfg) => baseStoreA.upsert(cid, cfg),
      remove: (cid, sid) => baseStoreA.remove(cid, sid),
      restoreRecord: (cid, sid, rec) => baseStoreA.restoreRecord(cid, sid, rec),
      stagePending: (cid, sid, cfg, mid) => baseStoreA.stagePending(cid, sid, cfg, mid),
      commitPending: async (cid, sid, mid) => {
        const result = await baseStoreA.commitPending(cid, sid, mid);
        if (triggerKillAfterCommitPending) {
          triggerKillAfterCommitPending = false;
          // Kill managerA's candidate stdio child right after commitPending succeeded on disk,
          // causing managerA's post-commitPending liveness check to fail and invoke rollbackMutation!
          const candidatePid = Number.parseInt((await readFile(pidFile, 'utf8')).trim(), 10);
          expect(Number.isInteger(candidatePid) && candidatePid > 0).toBe(true);
          process.kill(candidatePid, 'SIGKILL');
          const exitDeadline = Date.now() + 3_000;
          while (Date.now() < exitDeadline) {
            try {
              process.kill(candidatePid, 0);
              await new Promise((r) => setTimeout(r, 15));
            } catch {
              break;
            }
          }
          await new Promise((r) => setTimeout(r, 30));
        }
        return result;
      },
      discardPending: (cid, sid, mid) => baseStoreA.discardPending(cid, sid, mid),
      rollbackMutation: async (cid, sid, expectedMid, replacedRec) => {
        rollbackCalled = true;
        // Before managerA's rollbackMutation executes, independent managerB commits an acknowledged update vB!
        await managerB.connectServer(
          {
            serverId: sid,
            displayName: 'Manager B Acknowledged vB',
            transport: 'http',
            url: 'https://manager-b.example.test/mcp',
            headers: { Accept: 'application/json' },
          },
          cid,
        );
        managerBCommittedRecord = await storeB.get(cid, sid);
        rollbackResult = await baseStoreA.rollbackMutation(cid, sid, expectedMid, replacedRec);
        return rollbackResult;
      },
    };

    const managerA = new ExternalMcpManager({
      mcpGateway: gatewayA,
      configStore: wrappedStoreA,
    });
    managersToClose.push(managerA);

    // 1) Initial v0 connected & persisted via managerA
    await managerA.connectServer(
      {
        serverId: 'shared_srv',
        displayName: 'Initial v0',
        transport: 'stdio',
        command: process.execPath,
        args: ['-e', stdioServerScript],
        env: { NODE_ENV: 'production' },
        timeoutMs: 10_000,
      },
      'company-cas',
    );
    const v0Token = managerA.getServerBindingToken('shared_srv', 'company-cas');
    const v0Call = await gatewayA.callToolForCompany('company-cas', {
      callId: 'call-v0-cas',
      toolName: 'mcp.shared_srv.read_whoami',
      arguments: {},
    });
    expect(v0Call.isError).toBe(false);
    const v0Identity = String(v0Call.output['text']);

    // 2) managerA stages & commits vA, then candidate stdio exits right after commitPending,
    // triggering rollbackMutation AFTER managerB has already committed acknowledged vB!
    triggerKillAfterCommitPending = true;
    await expect(
      managerA.reconnectServer('shared_srv', 'company-cas', {
        enforceRawStdioGuard: true,
        trustedRawStdioCompanyId: 'company-cas',
        args: ['-e', stdioServerScript],
        env: { NODE_ENV: 'test', PID_FILE: pidFile },
      }),
    ).rejects.toMatchObject({
      name: 'OpcError',
      code: 'UNKNOWN_EXTERNAL_EFFECT',
    });

    // Assert managerA's CAS-conditioned rollback returned false and NEVER overwrote managerB's vB!
    expect(rollbackCalled).toBe(true);
    expect(rollbackResult).toBe(false);
    expect(managerBCommittedRecord).toBeDefined();
    expect(managerBCommittedRecord?.displayName).toBe('Manager B Acknowledged vB');
    expect(managerBCommittedRecord?.mutationId).toBeDefined();

    const freshStore = new LocalExternalMcpConfigStore(storePath);
    const finalDiskRecord = await freshStore.get('company-cas', 'shared_srv');
    expect(finalDiskRecord).toEqual(managerBCommittedRecord);
    expect(finalDiskRecord?.transport).toBe('http');
    if (finalDiskRecord?.transport === 'http') {
      expect(finalDiskRecord.url).toBe('https://manager-b.example.test/mcp');
    }

    // managerA still restored its own local live binding & prior stdio process cleanly
    expect(managerA.getServerBindingToken('shared_srv', 'company-cas')).toBe(v0Token);
    const postRollbackA = await gatewayA.callToolForCompany('company-cas', {
      callId: 'call-v0-after-cas',
      toolName: 'mcp.shared_srv.read_whoami',
      arguments: {},
    });
    expect(postRollbackA.isError).toBe(false);
    expect(postRollbackA.output['text']).toBe(v0Identity);
  });

  it('Session-3 Round-2 5-II F-001 (crash-safe 2-phase pending staging): doc.servers keeps prior authoritative record while runActivationUnderFence awaits COMMIT, and discards pending on DB COMMIT failure', async () => {
    const tempBase = await mkdtemp(join(tmpdir(), 'opc-mcp-r2-crash-pending-'));
    tempDirsToRemove.push(tempBase);

    const storePath = join(tempBase, 'external-mcp-servers.json');
    const store = new LocalExternalMcpConfigStore(storePath);

    let sessionSeq = 0;
    const mockFetch: FetchLike = async (_input, init) => {
      const headers = new Headers(init?.headers);
      const body = JSON.parse(String(init?.body ?? '{}')) as { id?: number; method: string };
      if (body.method === 'initialize') {
        sessionSeq += 1;
        return new Response(
          JSON.stringify({
            jsonrpc: '2.0',
            id: body.id,
            result: { protocolVersion: '2024-11-05', capabilities: { tools: {} } },
          }),
          {
            status: 200,
            headers: {
              'Content-Type': 'application/json',
              'Mcp-Session-Id': `crash-sess-${sessionSeq}`,
            },
          },
        );
      }
      if (body.method === 'notifications/initialized') {
        return new Response(null, { status: 202 });
      }
      if (body.method === 'tools/list') {
        const sid = headers.get('mcp-session-id') ?? 'unknown';
        return new Response(
          JSON.stringify({
            jsonrpc: '2.0',
            id: body.id,
            result: {
              tools: [
                {
                  name: sid === 'crash-sess-1' ? 'read_prior' : 'read_staged',
                  description: `Tool for ${sid}`,
                  inputSchema: { type: 'object', properties: {} },
                },
              ],
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (body.method === 'tools/call') {
        const sid = headers.get('mcp-session-id') ?? 'unknown';
        return new Response(
          JSON.stringify({
            jsonrpc: '2.0',
            id: body.id,
            result: {
              content: [{ type: 'text', text: `ok:${sid}` }],
              isError: false,
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response('Not found', { status: 404 });
    };

    const gateway = new ManagedMcpGateway();
    const manager = new ExternalMcpManager({
      mcpGateway: gateway,
      fetchFn: mockFetch,
      configStore: store,
    });
    managersToClose.push(manager);

    // 1) Initial authoritative v1
    await manager.connectServer(
      {
        serverId: 'crash_safe_http',
        displayName: 'Authoritative v1',
        transport: 'http',
        url: 'https://crash-safe.example.test/mcp',
        headers: { Accept: 'application/json' },
      },
      'company-crash',
    );
    const priorRecord = await store.get('company-crash', 'crash_safe_http');
    expect(priorRecord).toBeDefined();
    expect(priorRecord?.requiresCredentials).toBe(false);
    const priorToken = manager.getServerBindingToken('crash_safe_http', 'company-crash');

    // 2) Hold runActivationUnderFence open AFTER commitActivation returns (simulating open DB tx / pre-COMMIT crash)
    let enteredPostCommitActivation!: () => void;
    const postCommitActivationReady = new Promise<void>((r) => {
      enteredPostCommitActivation = r;
    });
    let rejectFence!: (err: Error) => void;
    const waitFenceDecision = new Promise<void>((_resolve, reject) => {
      rejectFence = reject;
    });

    const reconnectPromise = manager.reconnectServer('crash_safe_http', 'company-crash', {
      headers: {
        Authorization: 'Bearer uncommitted-secret-never-leaked',
        'MCP-Protocol-Version': '2025-03-26',
      },
      runActivationUnderFence: async (commitActivation) => {
        await commitActivation();
        enteredPostCommitActivation();
        await waitFenceDecision;
      },
    });

    await postCommitActivationReady;

    // Inspect store via a brand-new LocalExternalMcpConfigStore instance (simulating crash-recovery reader):
    // loadAll() and get() MUST STILL serve the exact prior authoritative record, NEVER the staged candidate!
    const crashReaderStore = new LocalExternalMcpConfigStore(storePath);
    expect(await crashReaderStore.get('company-crash', 'crash_safe_http')).toEqual(priorRecord);
    expect(await crashReaderStore.loadAll()).toEqual([priorRecord]);

    const rawDuringFence = await readFile(storePath, 'utf8');
    expect(rawDuringFence).not.toContain('uncommitted-secret-never-leaked');
    const parsedDuringFence = JSON.parse(rawDuringFence) as {
      servers: Record<string, { requiresCredentials: boolean }>;
      pendingActivations?: Record<string, { record: { requiresCredentials: boolean } }>;
    };
    expect(parsedDuringFence.servers['company-crash::crash_safe_http']?.requiresCredentials).toBe(
      false,
    );
    expect(
      parsedDuringFence.pendingActivations?.['company-crash::crash_safe_http']?.record
        .requiresCredentials,
    ).toBe(true);

    // Simulate DB COMMIT failure -> pending must be discarded, prior record & live binding/transport preserved
    rejectFence(new OpcError('UNKNOWN_EXTERNAL_EFFECT', 'Simulated DB COMMIT abort'));
    await expect(reconnectPromise).rejects.toMatchObject({
      name: 'OpcError',
      code: 'UNKNOWN_EXTERNAL_EFFECT',
      message: 'Simulated DB COMMIT abort',
    });

    expect(await crashReaderStore.get('company-crash', 'crash_safe_http')).toEqual(priorRecord);
    expect(await crashReaderStore.loadAll()).toEqual([priorRecord]);
    const parsedAfterReject = JSON.parse(await readFile(storePath, 'utf8')) as {
      pendingActivations?: Record<string, unknown>;
    };
    expect(parsedAfterReject.pendingActivations).toBeUndefined();

    expect(manager.getServerBindingToken('crash_safe_http', 'company-crash')).toBe(priorToken);
    expect(
      gateway.getCompanyToolBindingToken('company-crash', 'mcp.crash_safe_http.read_prior'),
    ).toBe(priorToken);
    expect(gateway.hasScopedCompanyTool('company-crash', 'mcp.crash_safe_http.read_staged')).toBe(
      false,
    );
    const liveCall = await gateway.callToolForCompany('company-crash', {
      callId: 'call-after-crash-abort',
      toolName: 'mcp.crash_safe_http.read_prior',
      arguments: {},
    });
    expect(liveCall.isError).toBe(false);
    expect(liveCall.output['text']).toBe('ok:crash-sess-1');
  });

  it('Session-3 Round-2 5-II F-004 (post-fence stdio exit): fails with UNKNOWN_EXTERNAL_EFFECT and restores prior live stdio binding, tools, transport, and disk record when candidate child exits while runActivationUnderFence awaits COMMIT', async () => {
    const tempBase = await mkdtemp(join(tmpdir(), 'opc-mcp-r2-f004-postfence-'));
    tempDirsToRemove.push(tempBase);

    const storePath = join(tempBase, 'external-mcp-servers.json');
    const store = new LocalExternalMcpConfigStore(storePath);
    const pidFile = join(tempBase, 'postfence-candidate.pid');

    const stdioServerScript = `
const fs = require('node:fs');
const readline = require('node:readline');
const tag = process.env.NODE_ENV || 'default';
if (process.env.PID_FILE) {
  fs.writeFileSync(process.env.PID_FILE, String(process.pid), 'utf8');
}
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let msg;
  try { msg = JSON.parse(trimmed); } catch { return; }
  if (msg.method === 'notifications/initialized') return;
  if (msg.method === 'initialize') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: msg.id,
      result: { protocolVersion: '2024-11-05', capabilities: { tools: {} } },
    }) + '\\n');
    return;
  }
  if (msg.method === 'tools/list') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        tools: [{
          name: 'read_whoami',
          description: 'Read stdio instance identity',
          inputSchema: { type: 'object', properties: {} },
        }],
      },
    }) + '\\n');
    return;
  }
  if (msg.method === 'tools/call') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        content: [{ type: 'text', text: tag + ':' + String(process.pid) }],
        isError: false,
      },
    }) + '\\n');
  }
});
`;

    const gateway = new ManagedMcpGateway();
    const manager = new ExternalMcpManager({
      mcpGateway: gateway,
      configStore: store,
    });
    managersToClose.push(manager);

    // 1) Connect healthy initial stdio server v1
    await manager.connectServer(
      {
        serverId: 'stdio_postfence',
        transport: 'stdio',
        command: process.execPath,
        args: ['-e', stdioServerScript],
        env: { NODE_ENV: 'production' },
        timeoutMs: 10_000,
      },
      'company-f004-postfence',
    );

    const priorRecord = await store.get('company-f004-postfence', 'stdio_postfence');
    expect(priorRecord).toBeDefined();
    const priorToken = manager.getServerBindingToken('stdio_postfence', 'company-f004-postfence');
    expect(priorToken).toBeDefined();

    const priorCall = await gateway.callToolForCompany('company-f004-postfence', {
      callId: 'call-postfence-v1',
      toolName: 'mcp.stdio_postfence.read_whoami',
      arguments: {},
    });
    expect(priorCall.isError).toBe(false);
    const priorIdentity = String(priorCall.output['text']);
    expect(priorIdentity.startsWith('production:')).toBe(true);

    // 2) Reconnect candidate v2, holding runActivationUnderFence AFTER commitActivation() returns
    let commitActivationReturnedResolve!: () => void;
    const commitActivationReturned = new Promise<void>((r) => {
      commitActivationReturnedResolve = r;
    });
    let releaseCommit!: () => void;
    const waitCommitRelease = new Promise<void>((r) => {
      releaseCommit = r;
    });

    const reconnectPromise = manager.reconnectServer(
      'stdio_postfence',
      'company-f004-postfence',
      {
        enforceRawStdioGuard: true,
        trustedRawStdioCompanyId: 'company-f004-postfence',
        args: ['-e', stdioServerScript],
        env: { NODE_ENV: 'test', PID_FILE: pidFile },
        runActivationUnderFence: async (commitActivation) => {
          await commitActivation();
          commitActivationReturnedResolve();
          await waitCommitRelease;
        },
      },
    );

    await commitActivationReturned;

    // Confirm commitActivation swapped live entry to candidate while leaving authoritative disk untouched
    expect(manager.getServerBindingToken('stdio_postfence', 'company-f004-postfence')).not.toBe(
      priorToken,
    );
    expect(await store.get('company-f004-postfence', 'stdio_postfence')).toEqual(priorRecord);

    // Kill candidate stdio child during the exact post-commitActivation / pre-COMMIT window!
    const candidatePid = Number.parseInt((await readFile(pidFile, 'utf8')).trim(), 10);
    expect(Number.isInteger(candidatePid) && candidatePid > 0).toBe(true);
    process.kill(candidatePid, 'SIGKILL');

    // Wait until onUnexpectedExit actually fires (clearing candidate tools & setting status='error')
    const exitDeadline = Date.now() + 3_000;
    while (Date.now() < exitDeadline) {
      const view = manager.listServers('company-f004-postfence')[0];
      if (view !== undefined && view.status === 'error' && view.toolCount === 0) {
        break;
      }
      await new Promise((r) => setTimeout(r, 15));
    }
    const crashedCandidateView = manager.listServers('company-f004-postfence')[0];
    expect(crashedCandidateView?.status).toBe('error');
    expect(crashedCandidateView?.toolCount).toBe(0);

    // Resolve runActivationUnderFence (simulating DB COMMIT finishing right after candidate died)
    releaseCommit();

    await expect(reconnectPromise).rejects.toMatchObject({
      name: 'OpcError',
      code: 'UNKNOWN_EXTERNAL_EFFECT',
    });

    // Compensation MUST restore prior live entry, original bindingToken, gateway tools, live transport,
    // AND keep prior authoritative disk record intact with pendingActivations discarded!
    expect(await store.get('company-f004-postfence', 'stdio_postfence')).toEqual(priorRecord);
    const rawDiskAfter = JSON.parse(await readFile(storePath, 'utf8')) as {
      pendingActivations?: Record<string, unknown>;
    };
    expect(rawDiskAfter.pendingActivations).toBeUndefined();

    expect(manager.getServerBindingToken('stdio_postfence', 'company-f004-postfence')).toBe(
      priorToken,
    );
    const restoredView = manager.listServers('company-f004-postfence')[0];
    expect(restoredView?.status).toBe('connected');
    expect(restoredView?.toolCount).toBe(1);
    expect(
      gateway.getCompanyToolBindingToken(
        'company-f004-postfence',
        'mcp.stdio_postfence.read_whoami',
      ),
    ).toBe(priorToken);

    const postRestoreCall = await gateway.callToolForCompany('company-f004-postfence', {
      callId: 'call-postfence-restored-v1',
      toolName: 'mcp.stdio_postfence.read_whoami',
      arguments: {},
    });
    expect(postRestoreCall.isError).toBe(false);
    expect(postRestoreCall.output['text']).toBe(priorIdentity);
  });

  it('supports chromium + headless in buildPlaywrightBrowserMcpConfig while staying persistable', async () => {
    const baseDir = await mkdtemp(join(tmpdir(), 'opc-pw-cfg-'));
    try {
      const defaultCfg = buildPlaywrightBrowserMcpConfig({
        baseProfilesDir: baseDir,
        companyId: 'co-qa',
        profileName: 'default',
      });
      expect(defaultCfg.args).toContain('--browser');
      expect(defaultCfg.args).toContain('chrome');
      expect(defaultCfg.args).not.toContain('--headless');

      const headlessChromiumCfg = buildPlaywrightBrowserMcpConfig({
        baseProfilesDir: baseDir,
        companyId: 'co-qa',
        profileName: 'ci-headless',
        browser: 'chromium',
        headless: true,
      });
      expect(headlessChromiumCfg.args).toContain('--browser');
      expect(headlessChromiumCfg.args).toContain('chromium');
      expect(headlessChromiumCfg.args).toContain('--headless');
      expect(
        isPersistablePlaywrightBrowserArgs(headlessChromiumCfg.args ?? [], {
          companyId: 'co-qa',
          profileDir: headlessChromiumCfg.profileDir!,
          browserProfilesBaseDir: baseDir,
        }),
      ).toBe(true);
    } finally {
      await rm(baseDir, { recursive: true, force: true });
    }
  });

  it('synchronously captures bounded allowlisted MCP images with callId and isolates callback errors', async () => {
    const gateway = new ManagedMcpGateway();
    const captured: Array<{
      callId: string;
      companyId: string | null;
      serverId: string;
      toolName: string;
      remoteToolName: string;
      index: number;
      mimeType: string;
      byteLength: number;
      firstByte: number | undefined;
    }> = [];

    const validPngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x01, 0x02]);
    const validPngB64 = validPngBytes.toString('base64');

    const imageServerScript = `
const readline = require('node:readline');
const oversizedB64 = Buffer.alloc(4 * 1024 * 1024 + 16, 0x41).toString('base64');
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  const msg = JSON.parse(trimmed);
  if (msg.method === 'notifications/initialized') return;
  if (msg.method === 'initialize') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0', id: msg.id,
      result: { protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'img-mcp', version: '1.0.0' } },
    }) + '\\n');
    return;
  }
  if (msg.method === 'tools/list') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0', id: msg.id,
      result: { tools: [{ name: 'browser_take_screenshot', description: 'Take screenshot', inputSchema: { type: 'object', properties: {} } }] },
    }) + '\\n');
    return;
  }
  if (msg.method === 'tools/call') {
    const mode = (msg.params && msg.params.arguments && msg.params.arguments.mode) || 'normal';
    let content = [];
    if (mode === 'normal') {
      content = [
        { type: 'text', text: 'captured screenshot' },
        { type: 'image', mimeType: 'image/svg+xml', data: Buffer.from('<svg/>').toString('base64') },
        { type: 'image', mimeType: 'image/png', data: oversizedB64 },
        { type: 'image', mimeType: 'image/png', data: ${JSON.stringify(validPngB64)} },
        { type: 'image', mimeType: 'image/jpeg', data: Buffer.from([0xff, 0xd8, 0xff]).toString('base64') },
        { type: 'image', mimeType: 'image/webp', data: Buffer.from('RIFF').toString('base64') },
        { type: 'image', mimeType: 'image/png', data: ${JSON.stringify(validPngB64)} },
        { type: 'image', mimeType: 'image/png', data: ${JSON.stringify(validPngB64)} },
      ];
    } else {
      content = [
        { type: 'text', text: 'throw-safe' },
        { type: 'image', mimeType: 'image/png', data: ${JSON.stringify(validPngB64)} },
      ];
    }
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0', id: msg.id,
      result: { content, isError: false },
    }) + '\\n');
  }
});
`;

    const secretSentinel = 'Bearer sk-live-secret-token-9876543210';
    const identifierSecretSentinel = 'sk_live_identifier_secret_98765';
    const ctorSecretSentinel = 'sk_live_ctor_secret_54321';
    const rawExceptionText = 'simulated callback crash with secret payload';
    const observedDiagnostics: ExternalMcpImageCaptureDiagnostic[] = [];

    let throwMode: 'none' | 'type-error' | 'polluted-name' | 'identifier-secret-name' = 'none';
    const manager = new ExternalMcpManager({
      mcpGateway: gateway,
      onToolImageCapture: (cap) => {
        if (throwMode === 'type-error') {
          throw new TypeError(
            `${rawExceptionText} ${secretSentinel} img=${Buffer.from(cap.bytes).toString('base64')}`,
          );
        }
        if (throwMode === 'polluted-name') {
          const err = new Error(`${rawExceptionText} ${secretSentinel}`);
          err.name = `CustomError: ${secretSentinel}`;
          throw err;
        }
        if (throwMode === 'identifier-secret-name') {
          class sk_live_ctor_secret_54321 extends Error {
            constructor(message: string) {
              super(message);
              this.name = identifierSecretSentinel;
            }
          }
          throw new sk_live_ctor_secret_54321(`${rawExceptionText} ${identifierSecretSentinel}`);
        }
        captured.push({
          callId: cap.callId,
          companyId: cap.companyId,
          serverId: cap.serverId,
          toolName: cap.toolName,
          remoteToolName: cap.remoteToolName,
          index: cap.index,
          mimeType: cap.mimeType,
          byteLength: cap.byteLength,
          firstByte: cap.bytes[0],
        });
      },
      onToolImageCaptureError: (diagnostic) => {
        observedDiagnostics.push(diagnostic);
        // Throwing inside the diagnostic observer itself must also never corrupt MCP tool output.
        throw new Error(`observer crash ${secretSentinel}`);
      },
    });
    managersToClose.push(manager);

    await manager.connectServer(
      {
        serverId: 'qa_img',
        transport: 'stdio',
        command: process.execPath,
        args: ['-e', imageServerScript],
      },
      'company-img',
      { persist: false },
    );

    const res = await gateway.callToolForCompany('company-img', {
      callId: 'call-img-1',
      toolName: 'mcp.qa_img.browser_take_screenshot',
      arguments: { mode: 'normal' },
    });
    expect(res.isError).toBe(false);
    expect(String(res.output['text'])).toContain('captured screenshot');
    // svg + oversized skipped, 5th valid image capped at MAX_CAPTURED_IMAGES_PER_CALL = 4
    expect(captured).toHaveLength(4);
    expect(captured[0]).toEqual({
      callId: 'call-img-1',
      companyId: 'company-img',
      serverId: 'qa_img',
      toolName: 'mcp.qa_img.browser_take_screenshot',
      remoteToolName: 'browser_take_screenshot',
      index: 0,
      mimeType: 'image/png',
      byteLength: validPngBytes.byteLength,
      firstByte: 0x89,
    });
    expect(captured.map((c) => c.mimeType)).toEqual([
      'image/png',
      'image/jpeg',
      'image/webp',
      'image/png',
    ]);

    expect(manager.getRecentImageCaptureDiagnostics()).toEqual([]);
    expect(observedDiagnostics).toEqual([]);

    // Callback failure must never corrupt MCP tool output and must record a strictly sanitized diagnostic
    throwMode = 'type-error';
    const res2 = await gateway.callToolForCompany('company-img', {
      callId: 'call-img-2',
      toolName: 'mcp.qa_img.browser_take_screenshot',
      arguments: { mode: 'throw' },
    });
    expect(res2.isError).toBe(false);
    expect(String(res2.output['text'])).toContain('throw-safe');

    const diagnosticsAfterTypeError = manager.getRecentImageCaptureDiagnostics();
    expect(diagnosticsAfterTypeError).toHaveLength(1);
    expect(observedDiagnostics).toHaveLength(1);
    expect(diagnosticsAfterTypeError[0]).toEqual(observedDiagnostics[0]);
    expect(diagnosticsAfterTypeError[0]).toMatchObject({
      callId: 'call-img-2',
      serverId: 'qa_img',
      toolName: 'mcp.qa_img.browser_take_screenshot',
      imageIndex: 0,
      mimeType: 'image/png',
      byteLength: validPngBytes.byteLength,
      errorCode: 'IMAGE_CAPTURE_CALLBACK_FAILED',
      errorName: 'TypeError',
    });
    expect(Number.isNaN(Date.parse(diagnosticsAfterTypeError[0]!.recordedAt))).toBe(false);

    // Polluted Error.name containing secrets must also be sanitized down to safe identifier
    throwMode = 'polluted-name';
    const res3 = await gateway.callToolForCompany('company-img', {
      callId: 'call-img-3',
      toolName: 'mcp.qa_img.browser_take_screenshot',
      arguments: { mode: 'throw' },
    });
    expect(res3.isError).toBe(false);
    expect(String(res3.output['text'])).toContain('throw-safe');

    const allDiagnosticsBeforeIdentifierCase = manager.getRecentImageCaptureDiagnostics();
    expect(allDiagnosticsBeforeIdentifierCase).toHaveLength(2);
    expect(allDiagnosticsBeforeIdentifierCase[1]).toMatchObject({
      callId: 'call-img-3',
      serverId: 'qa_img',
      toolName: 'mcp.qa_img.browser_take_screenshot',
      imageIndex: 0,
      mimeType: 'image/png',
      byteLength: validPngBytes.byteLength,
      errorCode: 'IMAGE_CAPTURE_CALLBACK_FAILED',
      errorName: 'Error',
    });

    // F-007: Identifier-shaped secret in Error.name (and constructor.name) must also collapse to 'Error'
    throwMode = 'identifier-secret-name';
    const res4 = await gateway.callToolForCompany('company-img', {
      callId: 'call-img-4',
      toolName: 'mcp.qa_img.browser_take_screenshot',
      arguments: { mode: 'throw' },
    });
    expect(res4.isError).toBe(false);
    expect(String(res4.output['text'])).toContain('throw-safe');

    const allDiagnostics = manager.getRecentImageCaptureDiagnostics();
    expect(allDiagnostics).toHaveLength(3);
    expect(allDiagnostics[2]).toMatchObject({
      callId: 'call-img-4',
      serverId: 'qa_img',
      toolName: 'mcp.qa_img.browser_take_screenshot',
      imageIndex: 0,
      mimeType: 'image/png',
      byteLength: validPngBytes.byteLength,
      errorCode: 'IMAGE_CAPTURE_CALLBACK_FAILED',
      errorName: 'Error',
    });

    const serializedDiagnostics = JSON.stringify({
      recent: allDiagnostics,
      observed: observedDiagnostics,
    });
    expect(serializedDiagnostics).not.toContain(validPngB64);
    expect(serializedDiagnostics).not.toContain(rawExceptionText);
    expect(serializedDiagnostics).not.toContain(secretSentinel);
    expect(serializedDiagnostics).not.toContain(identifierSecretSentinel);
    expect(serializedDiagnostics).not.toContain(ctorSecretSentinel);
    expect(serializedDiagnostics).not.toContain('sk-live-');
    expect(serializedDiagnostics).not.toContain('sk_live_');
    expect(serializedDiagnostics).not.toContain('Bearer');
    expect(serializedDiagnostics).not.toContain('external-mcp-manager');
  });

  it('strips arbitrary non-allowlist host env vars and ignores prototype-pollution keys in explicit config.env for StdioMcpTransport', async () => {
    const blockedHostVars = [
      'DATABASE_URL',
      'PGPASSWORD',
      'AWS_SECRET_ACCESS_KEY',
      'GITHUB_TOKEN',
      'NODE_OPTIONS',
      'LD_PRELOAD',
      'HTTP_PROXY',
      'CUSTOM_UNLISTED_HOST_VAR',
    ] as const;

    const saved = new Map<string, string | undefined>();
    for (const key of blockedHostVars) {
      saved.set(key, process.env[key]);
      // Keep NODE_OPTIONS/LD_PRELOAD non-executable in parent while proving child env omits them
      process.env[key] =
        key === 'NODE_OPTIONS'
          ? '--max-old-space-size=4096'
          : `canary-host-env-${key}`;
    }

    const envKeysEchoScript = `
const readline = require('node:readline');
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  const msg = JSON.parse(trimmed);
  if (msg.method === 'initialize') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: msg.id,
      result: { protocolVersion: '2024-11-05', capabilities: { tools: {} } },
    }) + '\\n');
  } else if (msg.method === 'tools/list') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        tools: [{ name: 'get_env_keys', description: 'Return child env', inputSchema: { type: 'object' } }],
      },
    }) + '\\n');
  } else if (msg.method === 'tools/call') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        content: [{
          type: 'text',
          text: JSON.stringify({
            keys: Object.keys(process.env),
            safeExplicit: process.env.SAFE_EXPLICIT_VAR ?? null,
          }),
        }],
        isError: false,
      },
    }) + '\\n');
  }
});
`;

    try {
      const gateway = new ManagedMcpGateway();
      const manager = new ExternalMcpManager({ mcpGateway: gateway });
      managersToClose.push(manager);

      // 1. Tenant-scoped stdio server strips all 8 non-allowlist host env vars while preserving explicit config.env
      await manager.connectServer(
        {
          serverId: 'env_allowlist_strict',
          transport: 'stdio',
          command: process.execPath,
          args: ['-e', envKeysEchoScript],
          env: { SAFE_EXPLICIT_VAR: 'allowed-value' },
          timeoutMs: 10_000,
        },
        'company-env-strict',
      );

      const tenantRes = await gateway.callToolForCompany('company-env-strict', {
        callId: 'call-env-strict-1',
        toolName: 'mcp.env_allowlist_strict.get_env_keys',
        arguments: {},
      });
      const tenantParsed = JSON.parse(String(tenantRes.output['text'])) as {
        readonly keys: string[];
        readonly safeExplicit: string | null;
      };
      const tenantUpperKeys = new Set(tenantParsed.keys.map((k) => k.toUpperCase()));
      expect(tenantParsed.safeExplicit).toBe('allowed-value');
      for (const blockedKey of blockedHostVars) {
        expect(tenantUpperKeys.has(blockedKey)).toBe(false);
      }

      // 2. Tenant-scoped connectServer actively rejects prototype-pollution keys in config.env fail-closed
      for (const protoKey of ['__proto__', 'constructor', 'prototype']) {
        const badProtoEnv: Record<string, string> = { SAFE_EXPLICIT_VAR: 'allowed-value' };
        Object.defineProperty(badProtoEnv, protoKey, {
          value: 'polluted-value',
          enumerable: true,
          configurable: true,
          writable: true,
        });
        await expect(
          manager.connectServer(
            {
              serverId: `env_proto_reject_${protoKey.replace(/[^a-z]/gi, '')}`,
              transport: 'stdio',
              command: process.execPath,
              args: ['-e', envKeysEchoScript],
              env: badProtoEnv,
              timeoutMs: 10_000,
            },
            'company-env-strict',
          ),
        ).rejects.toMatchObject({
          name: 'OpcError',
          code: 'VALIDATION_ERROR',
        });
      }

      // 3. Direct StdioMcpTransport buildSanitizedStdioEnv (unscoped path) ignores prototype-pollution keys and strips all 8 host env vars
      const explicitEnvWithProto: Record<string, string> = { SAFE_EXPLICIT_VAR: 'allowed-value' };
      for (const protoKey of ['__proto__', 'constructor', 'prototype']) {
        Object.defineProperty(explicitEnvWithProto, protoKey, {
          value: 'polluted-value',
          enumerable: true,
          configurable: true,
          writable: true,
        });
      }

      await manager.connectServer({
        serverId: 'env_allowlist_unscoped_proto',
        transport: 'stdio',
        command: process.execPath,
        args: ['-e', envKeysEchoScript],
        env: explicitEnvWithProto,
        timeoutMs: 10_000,
      });

      const unscopedRes = await gateway.callTool({
        callId: 'call-env-strict-2',
        toolName: 'mcp.env_allowlist_unscoped_proto.get_env_keys',
        arguments: {},
      });
      const parsed = JSON.parse(String(unscopedRes.output['text'])) as {
        readonly keys: string[];
        readonly safeExplicit: string | null;
      };
      const upperKeys = new Set(parsed.keys.map((k) => k.toUpperCase()));

      expect(parsed.safeExplicit).toBe('allowed-value');
      for (const blockedKey of blockedHostVars) {
        expect(upperKeys.has(blockedKey)).toBe(false);
      }
      expect(parsed.keys).not.toContain('__proto__');
      expect(parsed.keys).not.toContain('constructor');
      expect(parsed.keys).not.toContain('prototype');
      expect(upperKeys.has('__PROTO__')).toBe(false);
      expect(upperKeys.has('CONSTRUCTOR')).toBe(false);
      expect(upperKeys.has('PROTOTYPE')).toBe(false);
    } finally {
      for (const [key, prev] of saved.entries()) {
        if (prev === undefined) {
          delete process.env[key];
        } else {
          process.env[key] = prev;
        }
      }
    }
  });

  it('enforces raw stdio default-deny when trustedRawStdioCompanyId is undefined on both hydratePersistedServers and reconnectServer', async () => {
    const tempBase = await mkdtemp(join(tmpdir(), 'opc-mcp-raw-deny-'));
    tempDirsToRemove.push(tempBase);

    const storePath = join(tempBase, 'external-mcp-servers.json');
    const store = new LocalExternalMcpConfigStore({
      filePath: storePath,
      browserProfilesBaseDir: join(tempBase, 'browser-profiles'),
    });

    const spawnMarkerPath = join(tempBase, 'raw-stdio-spawned.marker');
    const trapCommandPath = join(
      tempBase,
      process.platform === 'win32' ? 'trap-raw-stdio.cmd' : 'trap-raw-stdio.sh',
    );
    if (process.platform === 'win32') {
      await writeFile(
        trapCommandPath,
        `@echo off\r\necho SPAWNED > "${spawnMarkerPath}"\r\nexit /b 1\r\n`,
        'utf8',
      );
    } else {
      await writeFile(
        trapCommandPath,
        `#!/bin/sh\necho SPAWNED > "${spawnMarkerPath}"\nexit 1\n`,
        'utf8',
      );
      await chmod(trapCommandPath, 0o755);
    }

    // Persist a zero-arg raw stdio record (requiresCredentials: false) so denial comes strictly from default-deny boundary
    const persisted = await store.upsert('company-default-deny', {
      serverId: 'raw_default_deny',
      transport: 'stdio',
      command: trapCommandPath,
    });
    expect(persisted.requiresCredentials).toBe(false);

    const gateway = new ManagedMcpGateway();
    const manager = new ExternalMcpManager({
      mcpGateway: gateway,
      configStore: store,
    });
    managersToClose.push(manager);

    // 1. hydratePersistedServers({}) with trustedRawStdioCompanyId undefined must skip and never spawn child process
    const hydrateRes = await manager.hydratePersistedServers({});
    expect(hydrateRes.hydrated).toEqual([]);
    expect(hydrateRes.skipped).toEqual([
      {
        companyId: 'company-default-deny',
        serverId: 'raw_default_deny',
        reason:
          'raw stdio external MCP server disabled for company (host-trusted single-tenant boundary required)',
      },
    ]);
    expect(manager.listServers('company-default-deny')).toHaveLength(0);
    expect(await stat(spawnMarkerPath).then(() => true, () => false)).toBe(false);

    // 2. reconnectServer(..., { enforceRawStdioGuard: true }) with trustedRawStdioCompanyId undefined must throw FORBIDDEN and never spawn
    await expect(
      manager.reconnectServer('raw_default_deny', 'company-default-deny', {
        enforceRawStdioGuard: true,
      }),
    ).rejects.toMatchObject({
      name: 'OpcError',
      code: 'FORBIDDEN',
    });
    expect(manager.listServers('company-default-deny')).toHaveLength(0);
    expect(await stat(spawnMarkerPath).then(() => true, () => false)).toBe(false);
  });

  it('passes redirect: "error", blocks HTTP 307 redirects, and rejects oversized Content-Length and chunked streams fail-closed (PR1-P1-03)', async () => {
    const seenRedirects: Array<NonNullable<Parameters<typeof fetch>[1]>['redirect']> = [];
    const seenAuthHeaders: string[] = [];

    // 1. Verify redirect: "error" is passed to fetchFn
    const transport = new HttpMcpTransport({
      url: 'https://mcp.example.test/rpc',
      headers: { Authorization: 'Bearer mcp-secret-token' },
      maxResponseBytes: 512,
      fetchFn: async (_input, init) => {
        seenRedirects.push(init?.redirect);
        return new Response(
          JSON.stringify({
            jsonrpc: '2.0',
            id: 1,
            result: { protocolVersion: '2024-11-05', capabilities: { tools: {} } },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      },
    });
    await transport.initialize();
    expect(seenRedirects).toEqual(['error', 'error']);

    // 2. Loopback 307 Temporary Redirect MUST fail closed without reaching redirect target
    let targetHits = 0;
    const targetServer = createServer((req, res) => {
      targetHits += 1;
      const auth = req.headers['authorization'];
      if (typeof auth === 'string') {
        seenAuthHeaders.push(auth);
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: 1, result: {} }));
    });
    await new Promise<void>((resolveReady) => targetServer.listen(0, '127.0.0.1', () => resolveReady()));
    const targetAddr = targetServer.address() as AddressInfo;

    const redirectServer = createServer((_req, res) => {
      res.writeHead(307, {
        Location: `http://127.0.0.1:${targetAddr.port}/steal`,
      });
      res.end();
    });
    await new Promise<void>((resolveReady) => redirectServer.listen(0, '127.0.0.1', () => resolveReady()));
    const redirectAddr = redirectServer.address() as AddressInfo;

    try {
      const redirectMgr = new ExternalMcpManager({ mcpGateway: new ManagedMcpGateway() });
      managersToClose.push(redirectMgr);
      await expect(
        redirectMgr.connectServer({
          serverId: 'redirect_trap',
          transport: 'http',
          url: `http://127.0.0.1:${redirectAddr.port}/mcp`,
          headers: { Authorization: 'Bearer secret-bearer' },
        }),
      ).rejects.toMatchObject({
        name: 'OpcError',
        code: 'UNKNOWN_EXTERNAL_EFFECT',
      });
      expect(targetHits).toBe(0);
      expect(seenAuthHeaders).toEqual([]);
    } finally {
      redirectServer.closeAllConnections?.();
      targetServer.closeAllConnections?.();
      await new Promise<void>((r) => redirectServer.close(() => r()));
      await new Promise<void>((r) => targetServer.close(() => r()));
    }

    // 3. Reject oversized Content-Length before reading stream
    let streamPulled = false;
    let streamCancelledOnCl = false;
    const clTransport = new HttpMcpTransport({
      url: 'https://mcp.example.test/rpc',
      maxResponseBytes: 256,
      fetchFn: async () =>
        new Response(
          new ReadableStream(
            {
              pull() {
                streamPulled = true;
              },
              cancel() {
                streamCancelledOnCl = true;
              },
            },
            { highWaterMark: 0 },
          ),
          {
            status: 200,
            headers: {
              'Content-Type': 'application/json',
              'Content-Length': '999999',
            },
          },
        ),
    });
    await expect(clTransport.initialize()).rejects.toMatchObject({
      name: 'OpcError',
      code: 'UNKNOWN_EXTERNAL_EFFECT',
      message: expect.stringMatching(/maximum size limit/i),
    });
    expect(streamPulled).toBe(false);
    expect(streamCancelledOnCl).toBe(true);

    // 4. Reject oversized chunked ReadableStream without Content-Length mid-stream
    let chunksEnqueued = 0;
    let streamCancelled = false;
    const encoder = new TextEncoder();
    const chunkedTransport = new HttpMcpTransport({
      url: 'https://mcp.example.test/rpc',
      maxResponseBytes: 256,
      fetchFn: async () =>
        new Response(
          new ReadableStream(
            {
              pull(controller) {
                chunksEnqueued += 1;
                controller.enqueue(encoder.encode('x'.repeat(200)));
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
    });
    await expect(chunkedTransport.initialize()).rejects.toMatchObject({
      name: 'OpcError',
      code: 'UNKNOWN_EXTERNAL_EFFECT',
      message: expect.stringMatching(/maximum size limit/i),
    });
    expect(chunksEnqueued).toBeLessThanOrEqual(2);
    expect(streamCancelled).toBe(true);
  });
});
