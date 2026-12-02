import { mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { OpcError } from '@opc/shared';
import {
  ExternalMcpManager,
  HttpModelGateway,
  ManagedMcpGateway,
  buildPlaywrightBrowserMcpConfig,
  classifyRemoteTool,
  parseExternalMcpConfigsJson,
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

    // Disconnect server and verify tools are completely unregistered.
    const disconnected = await manager.disconnectServer('browser_test');
    expect(disconnected).toEqual({ removedToolsCount: 2 });
    expect(gateway.hasTool('mcp.browser_test.browser_snapshot')).toBe(false);
    expect(gateway.hasTool('mcp.browser_test.browser_click')).toBe(false);
    expect(manager.listServers()).toHaveLength(0);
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
          transport: 'http',
          url: 'https://docs.example.test/mcp',
        },
        {
          serverId: 'local_tool',
          transport: 'stdio',
          command: 'node',
          args: ['server.js'],
        },
      ]),
    );
    expect(parsedConfigs).toHaveLength(2);
    expect(parseExternalMcpConfigsJson('   ')).toEqual([]);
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
});
