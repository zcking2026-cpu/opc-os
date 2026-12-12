import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  createOpcServer,
  createProductionServerDepsFromEnv,
  hydratePersistedExternalMcpServersFromDb,
} from '../../apps/server/src/index.js';
import {
  proposeChange,
  quarantineOrRevokeCapability,
  recordCapabilityEvaluation,
  runSandboxedRdTask,
} from '../../packages/evolution/src/index.js';
import {
  ExternalMcpManager,
  LocalArtifactStore,
  LocalExternalMcpConfigStore,
  ManagedMcpGateway,
  SandboxedCodingRuntimeAdapter,
  type SandboxRunRequest,
  type SandboxRunnerPort,
} from '../../packages/gateway/src/index.js';
import {
  CommandBus,
  bootstrapCompany,
  createPrincipal,
  registerProviderAccount,
  stopCompany,
  withIsolatedTestDb,
} from '../../packages/kernel/src/index.js';
import {
  registerContinuityPlan,
  transitionDegradationTier,
} from '../../packages/operations/src/index.js';
import {
  microUsd,
  type CapabilityId,
  type CompanyId,
  type PrincipalId,
} from '../../packages/shared/src/index.js';

type TestPool = Parameters<Parameters<typeof withIsolatedTestDb>[1]>[0];

const REPO_MIGRATIONS_DIR = resolve(process.cwd(), 'migrations');

const DEFAULT_QUOTA = {
  maxAgents: 12,
  maxRequests: 12,
  maxQueued: 24,
  maxWaitMs: 5_000,
};

function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

async function countDeniedAudits(
  pool: TestPool,
  companyId: CompanyId,
  principalId: PrincipalId,
): Promise<number> {
  const res = await pool.query<{ readonly cnt: string }>(
    `SELECT count(*)::text AS cnt
     FROM opc.audit_log
     WHERE company_id = $1
       AND principal_id = $2
       AND decision = 'DENY'`,
    [companyId, principalId],
  );
  return Number(res.rows[0]?.cnt ?? '0');
}

async function countAllowedAudits(
  pool: TestPool,
  companyId: CompanyId,
  principalId: PrincipalId,
): Promise<number> {
  const res = await pool.query<{ readonly cnt: string }>(
    `SELECT count(*)::text AS cnt
     FROM opc.audit_log
     WHERE company_id = $1
       AND principal_id = $2
       AND decision = 'ALLOW'`,
    [companyId, principalId],
  );
  return Number(res.rows[0]?.cnt ?? '0');
}

/**
 * Lightweight in-process JSON-RPC Streamable HTTP MCP server exposing one tool and counting
 * `initialize` handshakes (with optional deterministic pause hook for race tests).
 */
async function startMockHttpMcpServer(toolName: string): Promise<{
  readonly url: string;
  readonly getInitializeCount: () => number;
  readonly getObservedRequests: () => readonly {
    readonly rpcMethod: string;
    readonly url: string;
    readonly headers: Readonly<Record<string, string | string[] | undefined>>;
  }[];
  readonly pauseNextInitialize: () => {
    readonly entered: Promise<void>;
    readonly release: () => void;
  };
  readonly close: () => Promise<void>;
}> {
  let initializeCount = 0;
  const observedRequests: Array<{
    readonly rpcMethod: string;
    readonly url: string;
    readonly headers: Readonly<Record<string, string | string[] | undefined>>;
  }> = [];
  let pendingInitPause:
    | {
        readonly onEntered: () => void;
        readonly waitForRelease: Promise<void>;
      }
    | undefined;

  const server: Server = createServer((req, res) => {
    if (req.method !== 'POST') {
      res.writeHead(405).end();
      return;
    }
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      void (async () => {
        const bodyStr = Buffer.concat(chunks).toString('utf8');
        let rpc: { readonly id?: unknown; readonly method?: string; readonly params?: unknown };
        try {
          rpc = JSON.parse(bodyStr) as {
            readonly id?: unknown;
            readonly method?: string;
            readonly params?: unknown;
          };
        } catch {
          res.writeHead(400).end();
          return;
        }

        if (typeof rpc.method === 'string') {
          observedRequests.push({
            rpcMethod: rpc.method,
            url: req.url ?? '',
            headers: { ...req.headers },
          });
        }

        if (rpc.id === undefined) {
          res.writeHead(202).end();
          return;
        }

        let result: unknown;
        if (rpc.method === 'initialize') {
          initializeCount += 1;
          if (pendingInitPause !== undefined) {
            const pause = pendingInitPause;
            pendingInitPause = undefined;
            pause.onEntered();
            await pause.waitForRelease;
          }
          result = {
            protocolVersion: '2024-11-05',
            capabilities: { tools: {} },
            serverInfo: { name: 'mock-http-mcp-batch5', version: '1.0.0' },
          };
        } else if (rpc.method === 'tools/list') {
          result = {
            tools: [
              {
                name: toolName,
                description: `Batch 5 mock HTTP MCP tool ${toolName}`,
                inputSchema: {
                  type: 'object',
                  properties: { query: { type: 'string' } },
                },
              },
            ],
          };
        } else if (rpc.method === 'tools/call') {
          result = {
            content: [{ type: 'text', text: `ok:${toolName}:init=${initializeCount}` }],
            isError: false,
          };
        } else {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(
            JSON.stringify({
              jsonrpc: '2.0',
              id: rpc.id,
              error: { code: -32601, message: `Method not found: ${String(rpc.method)}` },
            }),
          );
          return;
        }

        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ jsonrpc: '2.0', id: rpc.id, result }));
      })();
    });
  });

  await new Promise<void>((resolveListen, rejectListen) => {
    server.once('error', rejectListen);
    server.listen(0, '127.0.0.1', () => {
      server.removeListener('error', rejectListen);
      resolveListen();
    });
  });

  const addr = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${addr.port}/mcp`,
    getInitializeCount: () => initializeCount,
    getObservedRequests: () => observedRequests,
    pauseNextInitialize: () => {
      let onEntered!: () => void;
      let release!: () => void;
      const entered = new Promise<void>((resolveEntered) => {
        onEntered = resolveEntered;
      });
      const waitForRelease = new Promise<void>((resolveRelease) => {
        release = resolveRelease;
      });
      pendingInitPause = { onEntered, waitForRelease };
      return { entered, release };
    },
    close: async () =>
      await new Promise<void>((resolveClose) => {
        server.close(() => resolveClose());
      }),
  };
}

type MockEmbeddingServerMode =
  | 'valid_64'
  | 'oversized_chunked'
  | 'oversized_content_length'
  | 'oversized_vector'
  | 'multi_data';

/**
 * Lightweight local OpenAI-compatible `/v1/embeddings` HTTP server for end-to-end
 * `HttpEmbeddingProvider` streaming size ceiling & anomalous vector/payload tests.
 */
async function startMockHttpEmbeddingServer(secretMarker: string): Promise<{
  readonly baseUrl: string;
  readonly setMode: (mode: MockEmbeddingServerMode) => void;
  readonly close: () => Promise<void>;
}> {
  let mode: MockEmbeddingServerMode = 'valid_64';
  const valid64 = Array.from({ length: 64 }, (_, i) => (i % 3 === 0 ? 1 : 0.25));
  const oversized256 = Array.from({ length: 256 }, (_, i) => (i % 5) + 1);

  const server: Server = createServer((req, res) => {
    if (req.method !== 'POST') {
      res.writeHead(405).end();
      return;
    }
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      if (mode === 'valid_64') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            object: 'list',
            data: [{ object: 'embedding', index: 0, embedding: valid64 }],
          }),
        );
        return;
      }

      if (mode === 'oversized_content_length') {
        const body = `${secretMarker}${'Z'.repeat(8_192)}`;
        res.writeHead(200, {
          'content-type': 'application/json',
          'content-length': String(Buffer.byteLength(body, 'utf8')),
        });
        res.end(body);
        return;
      }

      if (mode === 'oversized_chunked') {
        // Explicit Transfer-Encoding: chunked without Content-Length exceeding 2048 bytes
        res.writeHead(200, {
          'content-type': 'application/json',
          'transfer-encoding': 'chunked',
        });
        for (let i = 0; i < 12; i += 1) {
          res.write(`{"chunk":${i},"secret":"${secretMarker}","pad":"${'B'.repeat(400)}"}`);
        }
        res.end();
        return;
      }

      if (mode === 'oversized_vector') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            object: 'list',
            data: [{ object: 'embedding', index: 0, embedding: oversized256 }],
          }),
        );
        return;
      }

      // multi_data
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          object: 'list',
          data: [
            { object: 'embedding', index: 0, embedding: valid64, leak: secretMarker },
            { object: 'embedding', index: 1, embedding: valid64, leak: secretMarker },
          ],
        }),
      );
    });
  });

  await new Promise<void>((resolveListen, rejectListen) => {
    server.once('error', rejectListen);
    server.listen(0, '127.0.0.1', () => {
      server.removeListener('error', rejectListen);
      resolveListen();
    });
  });

  const addr = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${addr.port}/v1`,
    setMode: (nextMode: MockEmbeddingServerMode) => {
      mode = nextMode;
    },
    close: async () =>
      await new Promise<void>((resolveClose) => {
        server.close(() => resolveClose());
      }),
  };
}

function createDeterministicToolSandboxRunner(): SandboxRunnerPort {
  return {
    async run(req: SandboxRunRequest) {
      const rawScript = req.inputFiles?.['script.py'];
      const scriptText =
        rawScript instanceof Uint8Array
          ? Buffer.from(rawScript).toString('utf8')
          : typeof rawScript === 'string'
            ? rawScript
            : '';
      const markerMatch = /^#\s*MARKER=([A-Za-z0-9._:-]+)$/m.exec(scriptText);
      const marker = markerMatch?.[1] ?? 'unknown';

      const rawInput = req.inputFiles?.['input.json'];
      const inputText =
        rawInput instanceof Uint8Array
          ? Buffer.from(rawInput).toString('utf8')
          : typeof rawInput === 'string'
            ? rawInput
            : '{}';
      const parsedInput = JSON.parse(inputText) as Record<string, unknown>;

      return {
        runId: req.runId,
        exitCode: 0,
        stdout: '',
        stderr: '',
        timedOut: false,
        durationMs: 1,
        outputs: {
          'output.json': JSON.stringify({
            ok: true,
            marker,
            input: parsedInput,
          }),
        },
      };
    },
  };
}

function createDeterministicRdCodingRuntime(
  artifactStore: LocalArtifactStore,
): SandboxedCodingRuntimeAdapter {
  const rdSandboxRunner: SandboxRunnerPort = {
    async run(req: SandboxRunRequest) {
      const rawTaskJson = req.inputFiles?.['task.json'];
      const taskJsonStr =
        rawTaskJson instanceof Uint8Array
          ? Buffer.from(rawTaskJson).toString('utf8')
          : typeof rawTaskJson === 'string'
            ? rawTaskJson
            : '{}';
      const parsedTask = JSON.parse(taskJsonStr) as {
        readonly taskId?: string;
        readonly clientRequestKey?: string;
      };

      const rawTemplate = req.inputFiles?.['script_template.py'];
      const scriptSource =
        rawTemplate instanceof Uint8Array
          ? Buffer.from(rawTemplate).toString('utf8')
          : typeof rawTemplate === 'string'
            ? rawTemplate
            : '# MARKER=DEFAULT\nprint("ok")\n';

      const entryScriptPath =
        req.outputFilePaths?.find((p) => p !== 'patch.diff' && p !== 'receipt.json') ??
        'tools/custom/tool.py';

      const normalizedLines = scriptSource.replace(/\r\n/g, '\n').replace(/\n$/, '').split('\n');
      const diffText = [
        `diff --git a/${entryScriptPath} b/${entryScriptPath}`,
        'new file mode 100644',
        '--- /dev/null',
        `+++ b/${entryScriptPath}`,
        `@@ -0,0 +1,${normalizedLines.length} @@`,
        ...normalizedLines.map((line) => `+${line}`),
        '',
      ].join('\n');

      const receipt = {
        status: 'completed',
        clientRequestKey: parsedTask.clientRequestKey ?? req.runId,
        taskId: parsedTask.taskId ?? req.runId,
        summary: `Generated deterministic tool script at ${entryScriptPath}`,
        touchedPaths: [entryScriptPath],
        entryScriptPath,
      };

      return {
        runId: req.runId,
        exitCode: 0,
        stdout: '',
        stderr: '',
        timedOut: false,
        durationMs: 1,
        outputs: {
          [entryScriptPath]: scriptSource,
          'patch.diff': diffText,
          'receipt.json': JSON.stringify(receipt),
        },
      };
    },
  };

  return new SandboxedCodingRuntimeAdapter({
    sandboxRunner: rdSandboxRunner,
    artifactStore,
  });
}

async function publishRdProvenToolViaHttp(params: {
  readonly app: ReturnType<typeof createOpcServer>;
  readonly bus: CommandBus;
  readonly artifactStore: LocalArtifactStore;
  readonly companyId: CompanyId;
  readonly founderPrincipalId: PrincipalId;
  readonly founderToken: string;
  readonly slug: string;
  readonly marker: string;
  readonly idPrefix: string;
}): Promise<{ readonly capabilityId: CapabilityId; readonly versionId: string }> {
  const producer = await createPrincipal(params.bus, {
    companyId: params.companyId,
    actorPrincipalId: params.founderPrincipalId,
    idempotencyKey: `${params.idPrefix}-producer`,
    kind: 'agent',
    agentLifecycle: 'ACTIVE',
    name: `Producer-${params.idPrefix}`,
    permissions: ['step.claim', 'step.result.submit', 'org.request.route', 'view.query'],
  });
  const reviewer = await createPrincipal(params.bus, {
    companyId: params.companyId,
    actorPrincipalId: params.founderPrincipalId,
    idempotencyKey: `${params.idPrefix}-reviewer`,
    kind: 'human',
    name: `Reviewer-${params.idPrefix}`,
    permissions: ['step.verify', 'view.query'],
  });

  const entryScriptPath = `tools/${params.idPrefix}/tool.py`;
  const scriptSource = `# MARKER=${params.marker}\nprint("ok")\n`;
  const proposal = await proposeChange(params.bus, {
    companyId: params.companyId,
    actorPrincipalId: producer.result.principalId,
    idempotencyKey: `${params.idPrefix}-prop`,
    title: `Tool ${params.slug}`,
    targetCapabilitySlug: params.slug,
    touchedPaths: [entryScriptPath],
    costCapMicroUsd: microUsd(50_000n),
  });

  const rd = await runSandboxedRdTask(
    params.bus,
    {
      codingRuntime: createDeterministicRdCodingRuntime(params.artifactStore),
      artifactStore: params.artifactStore,
    },
    {
      companyId: params.companyId,
      actorPrincipalId: producer.result.principalId,
      idempotencyKey: `${params.idPrefix}-rd`,
      proposalId: proposal.result.proposalId,
      rdClientRequestKey: `rd-${params.idPrefix}-${randomUUID().slice(0, 8)}`,
      capabilityKind: 'Tool',
      command: ['python3', '/input/build.py'],
      inputFiles: { 'script_template.py': scriptSource },
      outputFilePaths: [entryScriptPath, 'patch.diff', 'receipt.json'],
      entryScriptPath,
      toolName: params.slug,
      worstCaseCostMicroUsd: microUsd(100n),
    },
  );
  expect(rd.result.status).toBe('completed');
  const registeredCap = rd.result.capability!;

  await recordCapabilityEvaluation(params.bus, {
    companyId: params.companyId,
    actorPrincipalId: reviewer.result.principalId,
    idempotencyKey: `${params.idPrefix}-eval`,
    capabilityVersionId: registeredCap.version.versionId,
    datasetRef: `holdout:${params.idPrefix}`,
    datasetHash: sha256Hex(`ds:${params.idPrefix}`),
    rubricHash: sha256Hex(`rubric:${params.idPrefix}`),
    verdict: 'PASS',
    profileMetrics: {
      sampleSize: 10,
      observedPasses: 10,
      unknownCount: 0,
      p95LatencyMs: 20,
      avgCostMicroUsd: microUsd(50n),
    },
  });

  const pubRes = await params.app.inject({
    method: 'POST',
    url: `/api/capabilities/${registeredCap.capability.capabilityId}/publish`,
    headers: { authorization: `Bearer ${params.founderToken}` },
    payload: {
      capabilityVersionId: registeredCap.version.versionId,
      targetStatus: 'ACTIVE',
      reason: `Publish ${params.slug}`,
      idempotencyKey: `${params.idPrefix}-pub`,
    },
  });
  expect(pubRes.statusCode).toBe(200);

  return {
    capabilityId: registeredCap.capability.capabilityId,
    versionId: registeredCap.version.versionId,
  };
}

describe('Batch 5C Hardening: External MCP Persistence/Reconnect/Revocation, Admin Fail-Closed Gates & HTTP Embedding Ceilings', () => {
  it('1) persists dynamic tenant HTTP MCP server across simulated server restart while isolating tenants and skipping stopped companies', async () => {
    await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
      const tempDir = await mkdtemp(join(tmpdir(), 'opc-batch5c-restart-'));
      const storePath = join(tempDir, 'external-mcp-servers.json');
      const profilesDir = join(tempDir, 'browser-profiles');
      const configStore = new LocalExternalMcpConfigStore({
        filePath: storePath,
        browserProfilesBaseDir: profilesDir,
      });
      const mockHttpMcp = await startMockHttpMcpServer('crm_lookup');
      const bus = new CommandBus(pool);

      const gateway1 = new ManagedMcpGateway();
      const manager1 = new ExternalMcpManager({
        mcpGateway: gateway1,
        browserProfilesBaseDir: profilesDir,
        configStore,
      });
      const app1 = createOpcServer({
        pool,
        bus,
        mcpGateway: gateway1,
        externalMcpManager: manager1,
      });

      let app2: ReturnType<typeof createOpcServer> | undefined;
      let app3: ReturnType<typeof createOpcServer> | undefined;

      try {
        await app1.ready();

        const companyA = await bootstrapCompany(pool, {
          companyName: 'Batch5C Restart Alpha',
          capMicroUsd: microUsd(10_000_000n),
          quotaPolicy: DEFAULT_QUOTA,
          idempotencyKey: 'b5c-restart-boot-a',
        });
        const companyB = await bootstrapCompany(pool, {
          companyName: 'Batch5C Restart Beta',
          capMicroUsd: microUsd(10_000_000n),
          quotaPolicy: DEFAULT_QUOTA,
          idempotencyKey: 'b5c-restart-boot-b',
        });

        // Connect HTTP MCP server for Tenant A via HTTP route
        const connectRes = await app1.inject({
          method: 'POST',
          url: '/api/mcp/servers',
          headers: { authorization: `Bearer ${companyA.founderToken!}` },
          payload: {
            transport: 'http',
            serverId: 'crm-alpha',
            displayName: 'Alpha CRM MCP',
            url: mockHttpMcp.url,
            headers: {
              Accept: 'application/json',
              'MCP-Protocol-Version': '2025-03-26',
            },
          },
        });
        expect(connectRes.statusCode).toBe(201);
        expect(connectRes.json()).toMatchObject({
          server: { serverId: 'crm-alpha', status: 'connected', toolCount: 1 },
        });

        // Verify persisted atomically on disk
        const rawStore = await readFile(storePath, 'utf8');
        expect(rawStore).toContain(`${companyA.companyId}::crm-alpha`);
        expect(await configStore.get(companyA.companyId, 'crm-alpha')).toBeDefined();

        // Simulate clean server shutdown -> live connections closed, persisted store kept intact
        await app1.close();

        // Simulate fresh server restart sharing only DB + LocalExternalMcpConfigStore
        const gateway2 = new ManagedMcpGateway();
        const manager2 = new ExternalMcpManager({
          mcpGateway: gateway2,
          browserProfilesBaseDir: profilesDir,
          configStore,
        });
        app2 = createOpcServer({
          pool,
          bus,
          mcpGateway: gateway2,
          externalMcpManager: manager2,
        });
        await app2.ready();

        // Tenant A's server & tool are hydrated and callable after restart
        const serversA = await app2.inject({
          method: 'GET',
          url: '/api/mcp/servers',
          headers: { authorization: `Bearer ${companyA.founderToken!}` },
        });
        expect(serversA.statusCode).toBe(200);
        expect(serversA.json()).toMatchObject({
          servers: [{ serverId: 'crm-alpha', status: 'connected', toolCount: 1 }],
          totalExternalTools: 1,
        });

        const toolsA = await app2.inject({
          method: 'GET',
          url: '/api/mcp/tools',
          headers: { authorization: `Bearer ${companyA.founderToken!}` },
        });
        expect(toolsA.statusCode).toBe(200);
        const toolNamesA = (toolsA.json() as { tools: Array<{ name: string }> }).tools.map(
          (t) => t.name,
        );
        expect(toolNamesA).toContain('mcp.crm-alpha.crm_lookup');

        const callA = await gateway2.callToolForCompany(companyA.companyId, {
          callId: 'b5c-post-restart-call',
          toolName: 'mcp.crm-alpha.crm_lookup',
          arguments: { query: 'health' },
        });
        expect(callA.isError).toBe(false);
        expect(String(callA.output['text'])).toContain('ok:crm_lookup');

        // Tenant B still sees ZERO servers & ZERO external tools
        const serversB = await app2.inject({
          method: 'GET',
          url: '/api/mcp/servers',
          headers: { authorization: `Bearer ${companyB.founderToken!}` },
        });
        expect(serversB.statusCode).toBe(200);
        expect(serversB.json()).toMatchObject({ servers: [], totalExternalTools: 0 });

        const toolsB = await app2.inject({
          method: 'GET',
          url: '/api/mcp/tools',
          headers: { authorization: `Bearer ${companyB.founderToken!}` },
        });
        expect(toolsB.statusCode).toBe(200);
        const toolNamesB = (toolsB.json() as { tools: Array<{ name: string }> }).tools.map(
          (t) => t.name,
        );
        expect(toolNamesB).not.toContain('mcp.crm-alpha.crm_lookup');

        // Stop Company A -> subsequent restart skips stopped company's persisted server
        await stopCompany(bus, {
          companyId: companyA.companyId,
          actorPrincipalId: companyA.founderPrincipalId,
          idempotencyKey: 'b5c-stop-a-before-restart',
          reason: 'Emergency halt before restart',
        });
        await app2.close();
        app2 = undefined;

        const gateway3 = new ManagedMcpGateway();
        const manager3 = new ExternalMcpManager({
          mcpGateway: gateway3,
          browserProfilesBaseDir: profilesDir,
          configStore,
        });
        const directHydrate = await hydratePersistedExternalMcpServersFromDb({
          pool,
          externalMcpManager: manager3,
        });
        expect(directHydrate.hydrated).toEqual([]);
        expect(directHydrate.skipped).toHaveLength(1);
        expect(directHydrate.skipped[0]?.serverId).toBe('crm-alpha');

        app3 = createOpcServer({
          pool,
          bus,
          mcpGateway: gateway3,
          externalMcpManager: manager3,
        });
        await app3.ready();
        expect(manager3.listServers(companyA.companyId)).toHaveLength(0);
      } finally {
        if (app3 !== undefined) {
          await app3.close();
        }
        if (app2 !== undefined) {
          await app2.close();
        }
        await app1.close().catch(() => undefined);
        await mockHttpMcp.close();
        await rm(tempDir, { recursive: true, force: true });
      }
    });
  });

  it('2) POST /api/mcp/servers/:id/reconnect rotates bindingToken, preserves promoted capability versions, rejects foreign tenant with 404, and enforces raw stdio guard', async () => {
    await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
      const tempDir = await mkdtemp(join(tmpdir(), 'opc-batch5c-reconnect-'));
      const artifactStore = new LocalArtifactStore(join(tempDir, 'artifacts'));
      const sandboxRunner = createDeterministicToolSandboxRunner();
      const storePath = join(tempDir, 'external-mcp-servers.json');
      const profilesDir = join(tempDir, 'browser-profiles');
      const configStore = new LocalExternalMcpConfigStore({
        filePath: storePath,
        browserProfilesBaseDir: profilesDir,
      });
      const mockHttpMcp = await startMockHttpMcpServer('crm_lookup');
      const bus = new CommandBus(pool);
      const mcpGateway = new ManagedMcpGateway();
      const externalMcpManager = new ExternalMcpManager({
        mcpGateway,
        browserProfilesBaseDir: profilesDir,
        configStore,
      });

      const app = createOpcServer({
        pool,
        bus,
        mcpGateway,
        externalMcpManager,
        artifactStore,
        sandboxRunner,
      });

      try {
        await app.ready();

        const companyA = await bootstrapCompany(pool, {
          companyName: 'Batch5C Reconnect Alpha',
          capMicroUsd: microUsd(10_000_000n),
          quotaPolicy: DEFAULT_QUOTA,
          idempotencyKey: 'b5c-reconn-boot-a',
        });
        const companyB = await bootstrapCompany(pool, {
          companyName: 'Batch5C Reconnect Beta',
          capMicroUsd: microUsd(10_000_000n),
          quotaPolicy: DEFAULT_QUOTA,
          idempotencyKey: 'b5c-reconn-boot-b',
        });

        // Publish a real DB-backed promoted Tool capability in Company A
        const promotedSlug = 'custom.batch5_promoted_tool';
        const published = await publishRdProvenToolViaHttp({
          app,
          bus,
          artifactStore,
          companyId: companyA.companyId,
          founderPrincipalId: companyA.founderPrincipalId,
          founderToken: companyA.founderToken!,
          slug: promotedSlug,
          marker: 'PROMOTED-V1',
          idPrefix: 'b5c-reconn',
        });

        const promotedTokenBefore = mcpGateway.getCompanyToolBindingToken(
          companyA.companyId,
          promotedSlug,
        );
        expect(promotedTokenBefore).toBeDefined();
        expect(promotedTokenBefore!.startsWith('ext-mcp:')).toBe(false);

        // Connect HTTP external MCP server for Company A
        const connectRes = await app.inject({
          method: 'POST',
          url: '/api/mcp/servers',
          headers: { authorization: `Bearer ${companyA.founderToken!}` },
          payload: {
            transport: 'http',
            serverId: 'crm-reconn',
            url: mockHttpMcp.url,
          },
        });
        expect(connectRes.statusCode).toBe(201);
        const initCountAfterConnect = mockHttpMcp.getInitializeCount();
        expect(initCountAfterConnect).toBe(1);

        const oldExternalToken = mcpGateway.getCompanyToolBindingToken(
          companyA.companyId,
          'mcp.crm-reconn.crm_lookup',
        );
        expect(oldExternalToken).toBeDefined();
        expect(oldExternalToken).toBe(
          externalMcpManager.getServerBindingToken('crm-reconn', companyA.companyId),
        );

        // Tenant B attempting to reconnect Tenant A's server -> 404 NOT_FOUND_OR_FORBIDDEN
        const foreignReconnect = await app.inject({
          method: 'POST',
          url: '/api/mcp/servers/crm-reconn/reconnect',
          headers: { authorization: `Bearer ${companyB.founderToken!}` },
        });
        expect(foreignReconnect.statusCode).toBe(404);
        expect(foreignReconnect.json()).toMatchObject({
          error: { code: 'NOT_FOUND_OR_FORBIDDEN' },
        });
        expect(
          mcpGateway.getCompanyToolBindingToken(companyA.companyId, 'mcp.crm-reconn.crm_lookup'),
        ).toBe(oldExternalToken);

        // Tenant A reconnects its own server -> 200, rotated bindingToken, fresh handshake, promoted tool intact
        const reconnectRes = await app.inject({
          method: 'POST',
          url: '/api/mcp/servers/crm-reconn/reconnect',
          headers: { authorization: `Bearer ${companyA.founderToken!}` },
        });
        expect(reconnectRes.statusCode).toBe(200);
        expect(reconnectRes.json()).toMatchObject({
          server: { serverId: 'crm-reconn', status: 'connected', toolCount: 1 },
        });
        expect(mockHttpMcp.getInitializeCount()).toBe(2);

        const newExternalToken = mcpGateway.getCompanyToolBindingToken(
          companyA.companyId,
          'mcp.crm-reconn.crm_lookup',
        );
        expect(newExternalToken).toBeDefined();
        expect(newExternalToken).not.toBe(oldExternalToken);
        expect(newExternalToken).toBe(
          externalMcpManager.getServerBindingToken('crm-reconn', companyA.companyId),
        );

        // Verify live external tool reflects new connection (init=2) and promoted tool stays intact
        const extCall = await mcpGateway.callToolForCompany(companyA.companyId, {
          callId: 'b5c-ext-after-reconn',
          toolName: 'mcp.crm-reconn.crm_lookup',
          arguments: { query: 'ping' },
        });
        expect(extCall.output['text']).toBe('ok:crm_lookup:init=2');

        expect(
          mcpGateway.getCompanyToolBindingToken(companyA.companyId, promotedSlug),
        ).toBe(promotedTokenBefore);
        const promotedCall = await mcpGateway.callToolForCompany(companyA.companyId, {
          callId: 'b5c-promoted-after-reconn',
          toolName: promotedSlug,
          arguments: { input: { check: true } },
        });
        expect(promotedCall.isError).toBe(false);
        expect(promotedCall.output).toMatchObject({ ok: true, marker: 'PROMOTED-V1' });

        // Quarantine the promoted capability directly in DB (bypassing HTTP) -> reconnect reconciles DB head & evicts it
        await quarantineOrRevokeCapability(bus, {
          companyId: companyA.companyId,
          actorPrincipalId: companyA.founderPrincipalId,
          idempotencyKey: 'b5c-reconn-quarantine-direct',
          capabilityId: published.capabilityId,
          versionId: published.versionId,
          action: 'QUARANTINE',
          reason: 'Direct DB quarantine verified by reconnect reconciliation',
        });
        expect(mcpGateway.hasScopedCompanyTool(companyA.companyId, promotedSlug)).toBe(true);

        const reconnectRes2 = await app.inject({
          method: 'POST',
          url: '/api/mcp/servers/crm-reconn/reconnect',
          headers: { authorization: `Bearer ${companyA.founderToken!}` },
        });
        expect(reconnectRes2.statusCode).toBe(200);
        expect(mcpGateway.hasScopedCompanyTool(companyA.companyId, promotedSlug)).toBe(false);
        expect(
          mcpGateway.getCompanyToolBindingToken(companyA.companyId, 'mcp.crm-reconn.crm_lookup'),
        ).not.toBe(newExternalToken);

        // F-009: Raw stdio connect on untrusted tenant -> 403 FORBIDDEN, ALLOW delta === 0, DENY delta === 1
        const allowBeforeStdioConnect = await countAllowedAudits(
          pool,
          companyA.companyId,
          companyA.founderPrincipalId,
        );
        const denyBeforeStdioConnect = await countDeniedAudits(
          pool,
          companyA.companyId,
          companyA.founderPrincipalId,
        );
        const stdioConnectDenied = await app.inject({
          method: 'POST',
          url: '/api/mcp/servers',
          headers: { authorization: `Bearer ${companyA.founderToken!}` },
          payload: {
            transport: 'stdio',
            serverId: 'untrusted-stdio-connect',
            command: process.execPath,
            args: ['-e', 'process.exit(0)'],
          },
        });
        expect(stdioConnectDenied.statusCode).toBe(403);
        expect(stdioConnectDenied.json()).toMatchObject({
          error: { code: 'FORBIDDEN' },
        });
        expect(
          await countAllowedAudits(pool, companyA.companyId, companyA.founderPrincipalId),
        ).toBe(allowBeforeStdioConnect);
        expect(
          await countDeniedAudits(pool, companyA.companyId, companyA.founderPrincipalId),
        ).toBe(denyBeforeStdioConnect + 1);

        // F-009: Persisted raw stdio entry for untrusted tenant is blocked with 403 FORBIDDEN on reconnect,
        // with ALLOW delta === 0 and DENY delta === 1!
        await configStore.upsert(companyA.companyId, {
          serverId: 'untrusted-stdio',
          transport: 'stdio',
          command: process.execPath,
          args: ['-e', 'process.exit(0)'],
        });
        const allowBeforeStdioReconnect = await countAllowedAudits(
          pool,
          companyA.companyId,
          companyA.founderPrincipalId,
        );
        const denyBeforeStdioReconnect = await countDeniedAudits(
          pool,
          companyA.companyId,
          companyA.founderPrincipalId,
        );
        const stdioReconnectDenied = await app.inject({
          method: 'POST',
          url: '/api/mcp/servers/untrusted-stdio/reconnect',
          headers: { authorization: `Bearer ${companyA.founderToken!}` },
        });
        expect(stdioReconnectDenied.statusCode).toBe(403);
        expect(stdioReconnectDenied.json()).toMatchObject({
          error: { code: 'FORBIDDEN' },
        });
        expect(
          await countAllowedAudits(pool, companyA.companyId, companyA.founderPrincipalId),
        ).toBe(allowBeforeStdioReconnect);
        expect(
          await countDeniedAudits(pool, companyA.companyId, companyA.founderPrincipalId),
        ).toBe(denyBeforeStdioReconnect + 1);
      } finally {
        await app.close();
        await mockHttpMcp.close();
        await rm(tempDir, { recursive: true, force: true });
      }
    });
  });

  it('3) DELETE /api/mcp/servers/:id disconnects and purges persisted config so server restart never resurrects it', async () => {
    await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
      const tempDir = await mkdtemp(join(tmpdir(), 'opc-batch5c-revoke-'));
      const storePath = join(tempDir, 'external-mcp-servers.json');
      const profilesDir = join(tempDir, 'browser-profiles');
      const configStore = new LocalExternalMcpConfigStore({
        filePath: storePath,
        browserProfilesBaseDir: profilesDir,
      });
      const mockHttpMcp = await startMockHttpMcpServer('ephemeral_op');
      const bus = new CommandBus(pool);

      const gateway1 = new ManagedMcpGateway();
      const manager1 = new ExternalMcpManager({
        mcpGateway: gateway1,
        browserProfilesBaseDir: profilesDir,
        configStore,
      });
      const app1 = createOpcServer({
        pool,
        bus,
        mcpGateway: gateway1,
        externalMcpManager: manager1,
      });

      let app2: ReturnType<typeof createOpcServer> | undefined;

      try {
        await app1.ready();

        const companyA = await bootstrapCompany(pool, {
          companyName: 'Batch5C Revoke Alpha',
          capMicroUsd: microUsd(10_000_000n),
          quotaPolicy: DEFAULT_QUOTA,
          idempotencyKey: 'b5c-revoke-boot-a',
        });
        const companyB = await bootstrapCompany(pool, {
          companyName: 'Batch5C Revoke Beta',
          capMicroUsd: microUsd(10_000_000n),
          quotaPolicy: DEFAULT_QUOTA,
          idempotencyKey: 'b5c-revoke-boot-b',
        });

        const connectRes = await app1.inject({
          method: 'POST',
          url: '/api/mcp/servers',
          headers: { authorization: `Bearer ${companyA.founderToken!}` },
          payload: {
            transport: 'http',
            serverId: 'ephemeral-crm',
            url: mockHttpMcp.url,
          },
        });
        expect(connectRes.statusCode).toBe(201);
        expect(await configStore.get(companyA.companyId, 'ephemeral-crm')).toBeDefined();

        // Cross-tenant DELETE is an idempotent no-op and leaves Company A's live & persisted config intact
        const foreignDelete = await app1.inject({
          method: 'DELETE',
          url: '/api/mcp/servers/ephemeral-crm',
          headers: { authorization: `Bearer ${companyB.founderToken!}` },
        });
        expect(foreignDelete.statusCode).toBe(200);
        expect(foreignDelete.json()).toEqual({
          serverId: 'ephemeral-crm',
          disconnected: true,
          removedToolsCount: 0,
        });
        expect(await configStore.get(companyA.companyId, 'ephemeral-crm')).toBeDefined();
        expect(
          gateway1.hasScopedCompanyTool(companyA.companyId, 'mcp.ephemeral-crm.ephemeral_op'),
        ).toBe(true);

        // Owner DELETE disconnects live transport, removes gateway tools, AND purges persisted config
        const ownerDelete = await app1.inject({
          method: 'DELETE',
          url: '/api/mcp/servers/ephemeral-crm',
          headers: { authorization: `Bearer ${companyA.founderToken!}` },
        });
        expect(ownerDelete.statusCode).toBe(200);
        expect(ownerDelete.json()).toEqual({
          serverId: 'ephemeral-crm',
          disconnected: true,
          removedToolsCount: 1,
        });
        expect(await configStore.get(companyA.companyId, 'ephemeral-crm')).toBeUndefined();
        expect(
          gateway1.hasScopedCompanyTool(companyA.companyId, 'mcp.ephemeral-crm.ephemeral_op'),
        ).toBe(false);

        await app1.close();

        // Simulated server restart MUST NOT resurrect the deleted server
        const gateway2 = new ManagedMcpGateway();
        const manager2 = new ExternalMcpManager({
          mcpGateway: gateway2,
          browserProfilesBaseDir: profilesDir,
          configStore,
        });
        app2 = createOpcServer({
          pool,
          bus,
          mcpGateway: gateway2,
          externalMcpManager: manager2,
        });
        await app2.ready();

        const serversAfterRestart = await app2.inject({
          method: 'GET',
          url: '/api/mcp/servers',
          headers: { authorization: `Bearer ${companyA.founderToken!}` },
        });
        expect(serversAfterRestart.statusCode).toBe(200);
        expect(serversAfterRestart.json()).toMatchObject({
          servers: [],
          totalExternalTools: 0,
        });
        expect(
          gateway2.hasScopedCompanyTool(companyA.companyId, 'mcp.ephemeral-crm.ephemeral_op'),
        ).toBe(false);
      } finally {
        if (app2 !== undefined) {
          await app2.close();
        }
        await app1.close().catch(() => undefined);
        await mockHttpMcp.close();
        await rm(tempDir, { recursive: true, force: true });
      }
    });
  });

  it('4) StopCompany, READ_ONLY continuity tier, and non-human principals (agent & service) fail closed with durable DENY audits across connect, delete, and reconnect', async () => {
    await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
      const tempDir = await mkdtemp(join(tmpdir(), 'opc-batch5c-gates-'));
      const storePath = join(tempDir, 'external-mcp-servers.json');
      const configStore = new LocalExternalMcpConfigStore(storePath);
      const mockHttpMcp = await startMockHttpMcpServer('guarded_ping');
      const bus = new CommandBus(pool);
      const mcpGateway = new ManagedMcpGateway();
      const externalMcpManager = new ExternalMcpManager({
        mcpGateway,
        configStore,
      });

      const app = createOpcServer({
        pool,
        bus,
        mcpGateway,
        externalMcpManager,
      });

      try {
        await app.ready();

        const companyA = await bootstrapCompany(pool, {
          companyName: 'Batch5C Admin Gates',
          capMicroUsd: microUsd(10_000_000n),
          quotaPolicy: DEFAULT_QUOTA,
          idempotencyKey: 'b5c-gates-boot-a',
        });

        // Connect a baseline HTTP MCP server as authorized human Founder
        const baselineConnect = await app.inject({
          method: 'POST',
          url: '/api/mcp/servers',
          headers: { authorization: `Bearer ${companyA.founderToken!}` },
          payload: {
            transport: 'http',
            serverId: 'guarded-srv',
            url: mockHttpMcp.url,
          },
        });
        expect(baselineConnect.statusCode).toBe(201);

        // Create an active agent principal AND a service principal (with capability.publish grant!)
        const agentPrincipal = await createPrincipal(bus, {
          companyId: companyA.companyId,
          actorPrincipalId: companyA.founderPrincipalId,
          idempotencyKey: 'b5c-gates-agent',
          kind: 'agent',
          agentLifecycle: 'ACTIVE',
          name: 'Active Agent With Grant',
          orgId: companyA.rootOrgId,
          permissions: ['capability.publish', 'view.query'],
          issueApiToken: true,
        });
        const servicePrincipal = await createPrincipal(bus, {
          companyId: companyA.companyId,
          actorPrincipalId: companyA.founderPrincipalId,
          idempotencyKey: 'b5c-gates-service',
          kind: 'service',
          name: 'Service Principal With Publish Grant',
          orgId: companyA.rootOrgId,
          permissions: ['capability.publish', 'view.query'],
          issueApiToken: true,
        });

        // (a) Active agent principal -> 403 FORBIDDEN + durable DENY audit on all 3 mutating MCP endpoints
        const agentDeniesBefore = await countDeniedAudits(
          pool,
          companyA.companyId,
          agentPrincipal.result.principalId,
        );
        const agentConnect = await app.inject({
          method: 'POST',
          url: '/api/mcp/servers',
          headers: { authorization: `Bearer ${agentPrincipal.result.apiToken!}` },
          payload: { transport: 'http', serverId: 'agent-blocked', url: mockHttpMcp.url },
        });
        const agentDelete = await app.inject({
          method: 'DELETE',
          url: '/api/mcp/servers/guarded-srv',
          headers: { authorization: `Bearer ${agentPrincipal.result.apiToken!}` },
        });
        const agentReconnect = await app.inject({
          method: 'POST',
          url: '/api/mcp/servers/guarded-srv/reconnect',
          headers: { authorization: `Bearer ${agentPrincipal.result.apiToken!}` },
        });
        for (const res of [agentConnect, agentDelete, agentReconnect]) {
          expect(res.statusCode).toBe(403);
          expect(res.json()).toMatchObject({ error: { code: 'FORBIDDEN' } });
        }
        expect(
          await countDeniedAudits(pool, companyA.companyId, agentPrincipal.result.principalId),
        ).toBe(agentDeniesBefore + 3);

        // (b) Service principal WITH capability.publish grant -> 403 FORBIDDEN + durable DENY audit (via post-rollback handler check!)
        const svcDeniesBefore = await countDeniedAudits(
          pool,
          companyA.companyId,
          servicePrincipal.result.principalId,
        );
        const svcConnect = await app.inject({
          method: 'POST',
          url: '/api/mcp/servers',
          headers: { authorization: `Bearer ${servicePrincipal.result.apiToken!}` },
          payload: { transport: 'http', serverId: 'svc-blocked', url: mockHttpMcp.url },
        });
        const svcDelete = await app.inject({
          method: 'DELETE',
          url: '/api/mcp/servers/guarded-srv',
          headers: { authorization: `Bearer ${servicePrincipal.result.apiToken!}` },
        });
        const svcReconnect = await app.inject({
          method: 'POST',
          url: '/api/mcp/servers/guarded-srv/reconnect',
          headers: { authorization: `Bearer ${servicePrincipal.result.apiToken!}` },
        });
        for (const res of [svcConnect, svcDelete, svcReconnect]) {
          expect(res.statusCode).toBe(403);
          expect(res.json()).toMatchObject({ error: { code: 'FORBIDDEN' } });
        }
        expect(
          await countDeniedAudits(pool, companyA.companyId, servicePrincipal.result.principalId),
        ).toBe(svcDeniesBefore + 3);

        // Baseline server remains connected & untouched
        expect(externalMcpManager.listServers(companyA.companyId)).toHaveLength(1);

        // (c) Transition continuity plan to READ_ONLY -> Founder blocked with 409 COMPANY_STOPPED + durable DENY audits
        const providerAcct = await registerProviderAccount(bus, {
          companyId: companyA.companyId,
          actorPrincipalId: companyA.founderPrincipalId,
          idempotencyKey: 'b5c-gates-acct',
          providerName: 'openai',
          accountFingerprint: 'fp-b5c-gates',
          credentialRef: 'vault://b5c/gates',
        });
        const plan = await registerContinuityPlan(bus, {
          companyId: companyA.companyId,
          actorPrincipalId: companyA.founderPrincipalId,
          idempotencyKey: 'b5c-gates-plan',
          providerKey: 'openai-b5c-gates',
          primaryAccountId: providerAcct.result.providerAccountId,
          fallbackTargets: [],
          max429BackoffMs: 5_000,
          emergencyReserveSlots: 1,
          agingThresholdSeconds: 60,
        });
        await transitionDegradationTier(bus, {
          companyId: companyA.companyId,
          actorPrincipalId: companyA.founderPrincipalId,
          idempotencyKey: 'b5c-gates-ro',
          planId: plan.result.planId,
          expectedVersion: 1,
          nextTier: 'READ_ONLY',
          triggerReason: 'Enter READ_ONLY for Batch 5C admin gate verification',
        });

        const founderDeniesBeforeRo = await countDeniedAudits(
          pool,
          companyA.companyId,
          companyA.founderPrincipalId,
        );
        const roConnect = await app.inject({
          method: 'POST',
          url: '/api/mcp/servers',
          headers: { authorization: `Bearer ${companyA.founderToken!}` },
          payload: { transport: 'http', serverId: 'ro-blocked', url: mockHttpMcp.url },
        });
        const roDelete = await app.inject({
          method: 'DELETE',
          url: '/api/mcp/servers/guarded-srv',
          headers: { authorization: `Bearer ${companyA.founderToken!}` },
        });
        const roReconnect = await app.inject({
          method: 'POST',
          url: '/api/mcp/servers/guarded-srv/reconnect',
          headers: { authorization: `Bearer ${companyA.founderToken!}` },
        });
        for (const res of [roConnect, roDelete, roReconnect]) {
          expect(res.statusCode).toBe(409);
          expect(res.json()).toMatchObject({ error: { code: 'COMPANY_STOPPED' } });
        }
        expect(
          await countDeniedAudits(pool, companyA.companyId, companyA.founderPrincipalId),
        ).toBe(founderDeniesBeforeRo + 3);
        expect(externalMcpManager.listServers(companyA.companyId)).toHaveLength(1);

        // (d) Recover READ_ONLY -> FULL, then StopCompany -> Founder blocked with 409 COMPANY_STOPPED + durable DENY audits
        await transitionDegradationTier(bus, {
          companyId: companyA.companyId,
          actorPrincipalId: companyA.founderPrincipalId,
          idempotencyKey: 'b5c-gates-full',
          planId: plan.result.planId,
          expectedVersion: 2,
          nextTier: 'FULL',
          triggerReason: 'Recover before StopCompany check',
        });
        await stopCompany(bus, {
          companyId: companyA.companyId,
          actorPrincipalId: companyA.founderPrincipalId,
          idempotencyKey: 'b5c-gates-stop',
          reason: 'StopCompany admin gate test',
        });

        const founderDeniesBeforeStop = await countDeniedAudits(
          pool,
          companyA.companyId,
          companyA.founderPrincipalId,
        );
        const stopConnect = await app.inject({
          method: 'POST',
          url: '/api/mcp/servers',
          headers: { authorization: `Bearer ${companyA.founderToken!}` },
          payload: { transport: 'http', serverId: 'stop-blocked', url: mockHttpMcp.url },
        });
        const stopDelete = await app.inject({
          method: 'DELETE',
          url: '/api/mcp/servers/guarded-srv',
          headers: { authorization: `Bearer ${companyA.founderToken!}` },
        });
        const stopReconnect = await app.inject({
          method: 'POST',
          url: '/api/mcp/servers/guarded-srv/reconnect',
          headers: { authorization: `Bearer ${companyA.founderToken!}` },
        });
        for (const res of [stopConnect, stopDelete, stopReconnect]) {
          expect(res.statusCode).toBe(409);
          expect(res.json()).toMatchObject({ error: { code: 'COMPANY_STOPPED' } });
        }
        expect(
          await countDeniedAudits(pool, companyA.companyId, companyA.founderPrincipalId),
        ).toBe(founderDeniesBeforeStop + 3);
      } finally {
        await app.close();
        await mockHttpMcp.close();
        await rm(tempDir, { recursive: true, force: true });
      }
    });
  });

  it('5) enforces HttpEmbeddingProvider streaming response size ceiling & vector length ceiling end-to-end via OPC_EMBEDDING_PROVIDER=http routes', async () => {
    await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
      const tempDir = await mkdtemp(join(tmpdir(), 'opc-batch5c-embed-'));
      const secretMarker = 'SECRET_EMBED_BODY_MARKER_8842';
      const mockEmbed = await startMockHttpEmbeddingServer(secretMarker);
      const bus = new CommandBus(pool);

      const deps = createProductionServerDepsFromEnv(
        {
          OPC_DISABLE_DOCKER: '1',
          OPC_DISABLE_BACKGROUND_WORKERS: '1',
          OPC_EMBEDDING_PROVIDER: 'http',
          OPC_EMBEDDING_BASE_URL: mockEmbed.baseUrl,
          OPC_EMBEDDING_MODEL: 'batch5c-embed-model',
          OPC_EMBEDDING_PROJECTION_MODE: 'folded_l2',
          OPC_EMBEDDING_MAX_RESPONSE_BYTES: '2048',
          OPC_EMBEDDING_MAX_VECTOR_LENGTH: '128',
        },
        {
          pool,
          bus,
          cwd: tempDir,
          autoStartWorkers: false,
        },
      );
      const app = createOpcServer(deps);

      try {
        await app.ready();

        const companyA = await bootstrapCompany(pool, {
          companyName: 'Batch5C Embedding Hardening',
          capMicroUsd: microUsd(10_000_000n),
          quotaPolicy: DEFAULT_QUOTA,
          idempotencyKey: 'b5c-embed-boot-a',
        });
        const headers = {
          authorization: `Bearer ${companyA.founderToken!}`,
          'content-type': 'application/json',
        };

        // (a) Valid 64-d response succeeds through /api/memory/propose and /api/memory/rag
        mockEmbed.setMode('valid_64');
        const proposeOk = await app.inject({
          method: 'POST',
          url: '/api/memory/propose',
          headers,
          payload: {
            scopeRef: 'company:general',
            purpose: 'ops',
            kind: 'semantic',
            epistemicType: 'Fact',
            title: 'Embedding smoke fact',
            contentText: 'Bounded HTTP embedding verified end to end',
            sourceRef: 'batch5c-test',
            idempotencyKey: 'b5c-embed-ok-1',
          },
        });
        expect(proposeOk.statusCode).toBe(201);

        const ragOk = await app.inject({
          method: 'POST',
          url: '/api/memory/rag',
          headers,
          payload: { queryText: 'bounded http embedding' },
        });
        expect(ragOk.statusCode).toBe(200);

        // (b) Oversized chunked response without Content-Length fails closed (502) with zero leakage
        mockEmbed.setMode('oversized_chunked');
        const proposeChunked = await app.inject({
          method: 'POST',
          url: '/api/memory/propose',
          headers,
          payload: {
            scopeRef: 'company:general',
            purpose: 'ops',
            kind: 'semantic',
            epistemicType: 'Fact',
            title: 'Chunked overflow fact',
            contentText: 'Should reject oversized chunked body',
            sourceRef: 'batch5c-test',
            idempotencyKey: 'b5c-embed-chunked-1',
          },
        });
        expect(proposeChunked.statusCode).toBe(502);
        expect(proposeChunked.body).not.toContain(secretMarker);
        expect(proposeChunked.json()).toMatchObject({
          error: {
            code: 'UNKNOWN_EXTERNAL_EFFECT',
            message: 'Embedding provider response exceeded maximum size limit',
          },
        });

        // (c) Oversized Content-Length fails closed (502) with zero leakage
        mockEmbed.setMode('oversized_content_length');
        const ragOversizedHeader = await app.inject({
          method: 'POST',
          url: '/api/memory/rag',
          headers,
          payload: { queryText: 'oversized content length query' },
        });
        expect(ragOversizedHeader.statusCode).toBe(502);
        expect(ragOversizedHeader.body).not.toContain(secretMarker);
        expect(ragOversizedHeader.json()).toMatchObject({
          error: {
            code: 'UNKNOWN_EXTERNAL_EFFECT',
            message: 'Embedding provider response exceeded maximum size limit',
          },
        });

        // (d) Oversized vector (> maxVectorLength=128) fails closed (400 VALIDATION_ERROR)
        mockEmbed.setMode('oversized_vector');
        const proposeOversizedVec = await app.inject({
          method: 'POST',
          url: '/api/memory/propose',
          headers,
          payload: {
            scopeRef: 'company:general',
            purpose: 'ops',
            kind: 'semantic',
            epistemicType: 'Fact',
            title: 'Oversized vector fact',
            contentText: 'Should reject 256-dim vector over maxVectorLength 128',
            sourceRef: 'batch5c-test',
            idempotencyKey: 'b5c-embed-vec-1',
          },
        });
        expect(proposeOversizedVec.statusCode).toBe(400);
        expect(proposeOversizedVec.json()).toMatchObject({
          error: {
            code: 'VALIDATION_ERROR',
            message: 'Embedding vector length exceeds configured maximum',
          },
        });

        // (e) Anomalous multi-item data array (data.length === 2) fails closed (502) with zero leakage
        mockEmbed.setMode('multi_data');
        const ragMultiData = await app.inject({
          method: 'POST',
          url: '/api/memory/rag',
          headers,
          payload: { queryText: 'multi data query' },
        });
        expect(ragMultiData.statusCode).toBe(502);
        expect(ragMultiData.body).not.toContain(secretMarker);
        expect(ragMultiData.json()).toMatchObject({
          error: {
            code: 'UNKNOWN_EXTERNAL_EFFECT',
          },
        });
      } finally {
        await app.close();
        await mockEmbed.close();
        await rm(tempDir, { recursive: true, force: true });
      }
    });
  });

  it('6) F-001: POST /api/mcp/servers accepts & reloads 2048-char HTTP URL and fails closed on 2049-char URL leaving live & persisted state unchanged', async () => {
    await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
      const tempDir = await mkdtemp(join(tmpdir(), 'opc-batch5c-f001-url-'));
      const storePath = join(tempDir, 'external-mcp-servers.json');
      const configStore = new LocalExternalMcpConfigStore(storePath);
      const mockHttpMcp = await startMockHttpMcpServer('url_cap_op');
      const bus = new CommandBus(pool);
      const gateway1 = new ManagedMcpGateway();
      const manager1 = new ExternalMcpManager({ mcpGateway: gateway1, configStore });
      const app1 = createOpcServer({
        pool,
        bus,
        mcpGateway: gateway1,
        externalMcpManager: manager1,
      });

      let app2: ReturnType<typeof createOpcServer> | undefined;

      try {
        await app1.ready();
        const companyA = await bootstrapCompany(pool, {
          companyName: 'Batch5C F001 URL Cap',
          capMicroUsd: microUsd(10_000_000n),
          quotaPolicy: DEFAULT_QUOTA,
          idempotencyKey: 'b5c-f001-boot-a',
        });

        const basePrefix = `${mockHttpMcp.url}/`;
        const url2048 = `${basePrefix}${'a'.repeat(2_048 - basePrefix.length)}`;
        const url2049 = `${basePrefix}${'b'.repeat(2_049 - basePrefix.length)}`;
        expect(url2048).toHaveLength(2_048);
        expect(url2049).toHaveLength(2_049);

        // Exactly 2048 chars -> 201 Created, persisted, reloadable
        const res2048 = await app1.inject({
          method: 'POST',
          url: '/api/mcp/servers',
          headers: { authorization: `Bearer ${companyA.founderToken!}` },
          payload: {
            transport: 'http',
            serverId: 'url-exact',
            url: url2048,
          },
        });
        expect(res2048.statusCode).toBe(201);
        const tokenBefore = manager1.getServerBindingToken('url-exact', companyA.companyId);
        expect(tokenBefore).toBeDefined();

        // 2049 chars attempting to overwrite existing live & persisted server -> 400 VALIDATION_ERROR, state unchanged
        const res2049 = await app1.inject({
          method: 'POST',
          url: '/api/mcp/servers',
          headers: { authorization: `Bearer ${companyA.founderToken!}` },
          payload: {
            transport: 'http',
            serverId: 'url-exact',
            url: url2049,
          },
        });
        expect(res2049.statusCode).toBe(400);
        expect(res2049.json()).toMatchObject({ error: { code: 'VALIDATION_ERROR' } });
        expect(manager1.getServerBindingToken('url-exact', companyA.companyId)).toBe(tokenBefore);
        const persisted = await configStore.get(companyA.companyId, 'url-exact');
        expect(persisted?.transport).toBe('http');
        if (persisted?.transport === 'http') {
          expect(persisted.url).toBe(url2048);
        }

        // Restart reloads the 2048-char persisted server cleanly
        await app1.close();
        const gateway2 = new ManagedMcpGateway();
        const manager2 = new ExternalMcpManager({ mcpGateway: gateway2, configStore });
        app2 = createOpcServer({
          pool,
          bus,
          mcpGateway: gateway2,
          externalMcpManager: manager2,
        });
        await app2.ready();
        expect(manager2.listServers(companyA.companyId)).toHaveLength(1);
        expect(
          gateway2.hasScopedCompanyTool(companyA.companyId, 'mcp.url-exact.url_cap_op'),
        ).toBe(true);
      } finally {
        if (app2 !== undefined) {
          await app2.close();
        }
        await app1.close().catch(() => undefined);
        await mockHttpMcp.close();
        await rm(tempDir, { recursive: true, force: true });
      }
    });
  });

  it('7) F-003 & F-007: post-handshake activation fence aborts on mid-handshake StopCompany or READ_ONLY with durable DENY audit, and restart hydration skips ARCHIVED and READ_ONLY companies with 0 handshakes', async () => {
    await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
      const tempDir = await mkdtemp(join(tmpdir(), 'opc-batch5c-f003-f007-'));
      const storePath = join(tempDir, 'external-mcp-servers.json');
      const configStore = new LocalExternalMcpConfigStore(storePath);
      const mockStopRace = await startMockHttpMcpServer('stop_race_op');
      const mockRoRace = await startMockHttpMcpServer('ro_race_op');
      const mockArchived = await startMockHttpMcpServer('archived_op');
      const mockReadOnlyHydrate = await startMockHttpMcpServer('ro_hydrate_op');
      const bus = new CommandBus(pool);

      const gateway = new ManagedMcpGateway();
      const manager = new ExternalMcpManager({ mcpGateway: gateway, configStore });
      const app = createOpcServer({
        pool,
        bus,
        mcpGateway: gateway,
        externalMcpManager: manager,
      });

      try {
        await app.ready();

        const companyStop = await bootstrapCompany(pool, {
          companyName: 'Batch5C F003 Stop Race',
          capMicroUsd: microUsd(10_000_000n),
          quotaPolicy: DEFAULT_QUOTA,
          idempotencyKey: 'b5c-f003-boot-stop',
        });
        const companyRo = await bootstrapCompany(pool, {
          companyName: 'Batch5C F003 ReadOnly Race',
          capMicroUsd: microUsd(10_000_000n),
          quotaPolicy: DEFAULT_QUOTA,
          idempotencyKey: 'b5c-f003-boot-ro',
        });
        const companyArchived = await bootstrapCompany(pool, {
          companyName: 'Batch5C F007 Archived',
          capMicroUsd: microUsd(10_000_000n),
          quotaPolicy: DEFAULT_QUOTA,
          idempotencyKey: 'b5c-f007-boot-archived',
        });

        // (a) Pause handshake on POST /api/mcp/servers, trigger StopCompany mid-handshake ->
        // activation aborts with 409 COMPANY_STOPPED, 0 tools registered, 0 persisted config, durable DENY audit!
        const deniesBeforeStopRace = await countDeniedAudits(
          pool,
          companyStop.companyId,
          companyStop.founderPrincipalId,
        );
        const stopPause = mockStopRace.pauseNextInitialize();
        const stopConnectPromise = app.inject({
          method: 'POST',
          url: '/api/mcp/servers',
          headers: { authorization: `Bearer ${companyStop.founderToken!}` },
          payload: {
            transport: 'http',
            serverId: 'stop-race-srv',
            url: mockStopRace.url,
          },
        });
        await stopPause.entered;

        await stopCompany(bus, {
          companyId: companyStop.companyId,
          actorPrincipalId: companyStop.founderPrincipalId,
          idempotencyKey: 'b5c-f003-stop-mid-handshake',
          reason: 'Emergency StopCompany during MCP handshake',
        });

        stopPause.release();
        const stopConnectRes = await stopConnectPromise;
        expect(stopConnectRes.statusCode).toBe(409);
        expect(stopConnectRes.json()).toMatchObject({ error: { code: 'COMPANY_STOPPED' } });
        expect(manager.listServers(companyStop.companyId)).toEqual([]);
        expect(
          gateway.hasScopedCompanyTool(companyStop.companyId, 'mcp.stop-race-srv.stop_race_op'),
        ).toBe(false);
        expect(await configStore.get(companyStop.companyId, 'stop-race-srv')).toBeUndefined();
        expect(
          await countDeniedAudits(pool, companyStop.companyId, companyStop.founderPrincipalId),
        ).toBe(deniesBeforeStopRace + 1);

        // (b) Pause handshake on POST /api/mcp/servers, trigger READ_ONLY continuity mid-handshake ->
        // activation aborts with 409 COMPANY_STOPPED, 0 tools registered, 0 persisted config, durable DENY audit!
        const roAcct = await registerProviderAccount(bus, {
          companyId: companyRo.companyId,
          actorPrincipalId: companyRo.founderPrincipalId,
          idempotencyKey: 'b5c-f003-ro-acct',
          providerName: 'openai',
          accountFingerprint: 'fp-b5c-f003-ro',
          credentialRef: 'vault://b5c/f003-ro',
        });
        const roPlan = await registerContinuityPlan(bus, {
          companyId: companyRo.companyId,
          actorPrincipalId: companyRo.founderPrincipalId,
          idempotencyKey: 'b5c-f003-ro-plan',
          providerKey: 'openai-b5c-f003-ro',
          primaryAccountId: roAcct.result.providerAccountId,
          fallbackTargets: [],
          max429BackoffMs: 5_000,
          emergencyReserveSlots: 1,
          agingThresholdSeconds: 60,
        });

        const deniesBeforeRoRace = await countDeniedAudits(
          pool,
          companyRo.companyId,
          companyRo.founderPrincipalId,
        );
        const roPause = mockRoRace.pauseNextInitialize();
        const roConnectPromise = app.inject({
          method: 'POST',
          url: '/api/mcp/servers',
          headers: { authorization: `Bearer ${companyRo.founderToken!}` },
          payload: {
            transport: 'http',
            serverId: 'ro-race-srv',
            url: mockRoRace.url,
          },
        });
        await roPause.entered;

        await transitionDegradationTier(bus, {
          companyId: companyRo.companyId,
          actorPrincipalId: companyRo.founderPrincipalId,
          idempotencyKey: 'b5c-f003-ro-mid-handshake',
          planId: roPlan.result.planId,
          expectedVersion: 1,
          nextTier: 'READ_ONLY',
          triggerReason: 'Enter READ_ONLY during MCP handshake',
        });

        roPause.release();
        const roConnectRes = await roConnectPromise;
        expect(roConnectRes.statusCode).toBe(409);
        expect(roConnectRes.json()).toMatchObject({ error: { code: 'COMPANY_STOPPED' } });
        expect(manager.listServers(companyRo.companyId)).toEqual([]);
        expect(
          gateway.hasScopedCompanyTool(companyRo.companyId, 'mcp.ro-race-srv.ro_race_op'),
        ).toBe(false);
        expect(await configStore.get(companyRo.companyId, 'ro-race-srv')).toBeUndefined();
        expect(
          await countDeniedAudits(pool, companyRo.companyId, companyRo.founderPrincipalId),
        ).toBe(deniesBeforeRoRace + 1);

        // (c) F-007: Restart hydration skips ARCHIVED company (0 handshake attempts!) AND skips READ_ONLY company (0 handshake attempts!)
        await configStore.upsert(companyArchived.companyId, {
          serverId: 'archived-srv',
          transport: 'http',
          url: mockArchived.url,
        });
        await configStore.upsert(companyRo.companyId, {
          serverId: 'ro-persisted-srv',
          transport: 'http',
          url: mockReadOnlyHydrate.url,
        });
        await pool.query(`UPDATE opc.company SET status = 'ARCHIVED' WHERE id = $1`, [
          companyArchived.companyId,
        ]);

        const restartGateway = new ManagedMcpGateway();
        const restartManager = new ExternalMcpManager({
          mcpGateway: restartGateway,
          configStore,
        });
        const hydrateRes = await hydratePersistedExternalMcpServersFromDb({
          pool,
          externalMcpManager: restartManager,
        });
        expect(hydrateRes.hydrated).toEqual([]);
        expect(hydrateRes.skipped.map((s) => s.serverId).sort()).toEqual([
          'archived-srv',
          'ro-persisted-srv',
        ]);
        expect(mockArchived.getInitializeCount()).toBe(0);
        expect(mockReadOnlyHydrate.getInitializeCount()).toBe(0);
        expect(restartManager.listServers(companyArchived.companyId)).toEqual([]);
        expect(restartManager.listServers(companyRo.companyId)).toEqual([]);
        await restartManager.closeAll();

        // (d) F-007 uncached per-server hydration + post-handshake fence:
        // Active company has 2 persisted servers; StopCompany fires while server 1 is paused in handshake ->
        // server 1 aborts activation under company_guard fence (0 tools) AND server 2 skips uncached (0 handshakes)!
        const companyMidHydrate = await bootstrapCompany(pool, {
          companyName: 'Batch5C F007 Mid-Hydration Stop',
          capMicroUsd: microUsd(10_000_000n),
          quotaPolicy: DEFAULT_QUOTA,
          idempotencyKey: 'b5c-f007-boot-mid-hydrate',
        });
        const mockMidSrv1 = await startMockHttpMcpServer('mid_srv1_op');
        const mockMidSrv2 = await startMockHttpMcpServer('mid_srv2_op');
        const midHydrateStore = new LocalExternalMcpConfigStore(
          join(tempDir, 'mid-hydrate-store.json'),
        );
        try {
          await midHydrateStore.upsert(companyMidHydrate.companyId, {
            serverId: 'aaa-first',
            transport: 'http',
            url: mockMidSrv1.url,
          });
          await midHydrateStore.upsert(companyMidHydrate.companyId, {
            serverId: 'bbb-second',
            transport: 'http',
            url: mockMidSrv2.url,
          });

          const midGateway = new ManagedMcpGateway();
          const midManager = new ExternalMcpManager({
            mcpGateway: midGateway,
            configStore: midHydrateStore,
          });
          const midPause = mockMidSrv1.pauseNextInitialize();
          const midHydratePromise = hydratePersistedExternalMcpServersFromDb({
            pool,
            externalMcpManager: midManager,
          });
          await midPause.entered;

          await stopCompany(bus, {
            companyId: companyMidHydrate.companyId,
            actorPrincipalId: companyMidHydrate.founderPrincipalId,
            idempotencyKey: 'b5c-f007-stop-mid-hydrate',
            reason: 'StopCompany during hydration handshake',
          });

          midPause.release();
          const midRes = await midHydratePromise;
          expect(midRes.hydrated).toEqual([]);
          expect(midRes.skipped.map((s) => s.serverId).sort()).toEqual([
            'aaa-first',
            'bbb-second',
          ]);
          expect(mockMidSrv1.getInitializeCount()).toBe(1);
          expect(mockMidSrv2.getInitializeCount()).toBe(0);
          expect(midManager.listServers(companyMidHydrate.companyId)).toEqual([]);
          expect(
            midGateway.hasScopedCompanyTool(
              companyMidHydrate.companyId,
              'mcp.aaa-first.mid_srv1_op',
            ),
          ).toBe(false);
          await midManager.closeAll();
        } finally {
          await mockMidSrv1.close();
          await mockMidSrv2.close();
        }
      } finally {
        await app.close();
        await mockStopRace.close();
        await mockRoRace.close();
        await mockArchived.close();
        await mockReadOnlyHydrate.close();
        await rm(tempDir, { recursive: true, force: true });
      }
    });
  });

  it('8) F-005: keeps opaque credential headers, opaque env vars, and HTTP URL query params off disk, enforces resupply, rejects tampered JSON, and hydrates allowlisted non-secret configs', async () => {
    await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
      const tempDir = await mkdtemp(join(tmpdir(), 'opc-batch5c-f005-allowlist-'));
      const storePath = join(tempDir, 'external-mcp-servers.json');
      const configStore = new LocalExternalMcpConfigStore(storePath);
      const mockSafeHttp = await startMockHttpMcpServer('allowlisted_op');
      const mockOpaqueHdrHttp = await startMockHttpMcpServer('opaque_hdr_op');
      const mockQueryHttp = await startMockHttpMcpServer('query_secret_op');
      const bus = new CommandBus(pool);

      const inlineStdioScript = `
const readline = require('node:readline');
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
        tools: [{ name: 'stdio_read', description: 'Read stdio', inputSchema: { type: 'object', properties: {} } }],
      },
    }) + '\\n');
  }
});
`;

      let app1: ReturnType<typeof createOpcServer> | undefined;
      let app2: ReturnType<typeof createOpcServer> | undefined;

      try {
        const companyA = await bootstrapCompany(pool, {
          companyName: 'Batch5C F005 Allowlist',
          capMicroUsd: microUsd(10_000_000n),
          quotaPolicy: DEFAULT_QUOTA,
          idempotencyKey: 'b5c-f005-boot-a',
        });

        const gateway1 = new ManagedMcpGateway();
        const manager1 = new ExternalMcpManager({ mcpGateway: gateway1, configStore });
        app1 = createOpcServer({
          pool,
          bus,
          mcpGateway: gateway1,
          externalMcpManager: manager1,
          trustedRawStdioCompanyId: companyA.companyId,
        });
        await app1.ready();

        const opaqueVendorSig = '9f8e7d6c5b4a3210fedcba9876543210';
        const opaqueHmac = 'abc123opaque';
        const opaqueQuery = 'opaque123';
        const opaqueEnvProof = 'opaque-9f8e7d6c5b4a';
        const dbUrlSecret = 'postgres://u:p@host/db';
        const cliTokenSecret = 'opaque-cli-arg-token-8821';
        const cliApiKeySecret = 'sk-cli-arg-key-9922';

        // (a) HTTP server with opaque credential headers + valid allowlisted header
        const opaqueHdrRes = await app1.inject({
          method: 'POST',
          url: '/api/mcp/servers',
          headers: { authorization: `Bearer ${companyA.founderToken!}` },
          payload: {
            transport: 'http',
            serverId: 'opaque-hdr-srv',
            url: mockOpaqueHdrHttp.url,
            headers: {
              'X-Vendor-Sig': opaqueVendorSig,
              'X-Custom-HMAC': opaqueHmac,
              'MCP-Protocol-Version': '2025-03-26',
            },
          },
        });
        expect(opaqueHdrRes.statusCode).toBe(201);

        // (b) HTTP server with opaque URL query string
        const queryRes = await app1.inject({
          method: 'POST',
          url: '/api/mcp/servers',
          headers: { authorization: `Bearer ${companyA.founderToken!}` },
          payload: {
            transport: 'http',
            serverId: 'query-srv',
            url: `${mockQueryHttp.url}?s=${opaqueQuery}`,
          },
        });
        expect(queryRes.statusCode).toBe(201);

        // (c) Trusted stdio server with opaque env vars + valid allowlisted env vars
        const stdioRes = await app1.inject({
          method: 'POST',
          url: '/api/mcp/servers',
          headers: { authorization: `Bearer ${companyA.founderToken!}` },
          payload: {
            transport: 'stdio',
            serverId: 'opaque-env-srv',
            command: process.execPath,
            args: ['-e', inlineStdioScript],
            env: {
              VENDOR_PROOF: opaqueEnvProof,
              DATABASE_URL: dbUrlSecret,
              NODE_ENV: 'test',
              LOG_LEVEL: 'info',
            },
          },
        });
        expect(stdioRes.statusCode).toBe(201);

        // (c2) Trusted raw stdio server with ONLY allowlisted env but secret CLI arguments (Audit 5-II F-001)
        const cliSecretStdioRes = await app1.inject({
          method: 'POST',
          url: '/api/mcp/servers',
          headers: { authorization: `Bearer ${companyA.founderToken!}` },
          payload: {
            transport: 'stdio',
            serverId: 'cli-secret-stdio',
            command: process.execPath,
            args: [
              '-e',
              inlineStdioScript,
              '--',
              '--token',
              cliTokenSecret,
              `--api-key=${cliApiKeySecret}`,
              dbUrlSecret,
            ],
            env: {
              NODE_ENV: 'test',
            },
          },
        });
        expect(cliSecretStdioRes.statusCode).toBe(201);

        // (d) HTTP server with ONLY allowlisted non-secret protocol headers
        const safeRes = await app1.inject({
          method: 'POST',
          url: '/api/mcp/servers',
          headers: { authorization: `Bearer ${companyA.founderToken!}` },
          payload: {
            transport: 'http',
            serverId: 'safe-http-srv',
            url: mockSafeHttp.url,
            headers: {
              Accept: 'application/json',
              'MCP-Protocol-Version': '2025-03-26',
            },
          },
        });
        expect(safeRes.statusCode).toBe(201);

        // Verify ZERO opaque credentials/queries/raw stdio args ever touch disk while allowlisted fields persist
        const rawDisk = await readFile(storePath, 'utf8');
        for (const secret of [
          opaqueVendorSig,
          opaqueHmac,
          opaqueQuery,
          opaqueEnvProof,
          dbUrlSecret,
          cliTokenSecret,
          cliApiKeySecret,
          'stdio_read',
        ]) {
          expect(rawDisk).not.toContain(secret);
        }
        expect(rawDisk).toContain('"Accept": "application/json"');
        expect(rawDisk).toContain('"MCP-Protocol-Version": "2025-03-26"');
        expect(rawDisk).toContain('"NODE_ENV": "test"');
        expect(rawDisk).toContain('"LOG_LEVEL": "info"');

        // Verify persisted flags: omitted credentials/args require resupply, allowlisted server does not
        const pOpaqueHdr = await configStore.get(companyA.companyId, 'opaque-hdr-srv');
        expect(pOpaqueHdr?.requiresCredentials).toBe(true);
        const pQuery = await configStore.get(companyA.companyId, 'query-srv');
        expect(pQuery?.requiresCredentials).toBe(true);
        if (pQuery?.transport === 'http') {
          expect(pQuery.url).toBe(mockQueryHttp.url);
          expect(pQuery.redactedHeaderKeys).toEqual(['url:query']);
        }
        const pStdio = await configStore.get(companyA.companyId, 'opaque-env-srv');
        expect(pStdio?.requiresCredentials).toBe(true);
        if (pStdio?.transport === 'stdio') {
          expect(pStdio.args).toBeUndefined();
          expect(pStdio.redactedArgsCount).toBe(2);
        }
        const pCliSecretStdio = await configStore.get(companyA.companyId, 'cli-secret-stdio');
        expect(pCliSecretStdio?.requiresCredentials).toBe(true);
        if (pCliSecretStdio?.transport === 'stdio') {
          expect(pCliSecretStdio.args).toBeUndefined();
          expect(pCliSecretStdio.redactedArgsCount).toBe(7);
        }
        const pSafe = await configStore.get(companyA.companyId, 'safe-http-srv');
        expect(pSafe?.requiresCredentials).toBe(false);

        // Reconnect rejects credential/arg-omitted servers (400 VALIDATION_ERROR) and succeeds on allowlisted server
        for (const sid of ['opaque-hdr-srv', 'query-srv', 'opaque-env-srv', 'cli-secret-stdio']) {
          const reconnBlocked = await app1.inject({
            method: 'POST',
            url: `/api/mcp/servers/${sid}/reconnect`,
            headers: { authorization: `Bearer ${companyA.founderToken!}` },
          });
          expect(reconnBlocked.statusCode).toBe(400);
          expect(reconnBlocked.json()).toMatchObject({ error: { code: 'VALIDATION_ERROR' } });
        }
        const reconnSafe = await app1.inject({
          method: 'POST',
          url: '/api/mcp/servers/safe-http-srv/reconnect',
          headers: { authorization: `Bearer ${companyA.founderToken!}` },
        });
        expect(reconnSafe.statusCode).toBe(200);

        const opaqueHdrInitsBeforeRestart = mockOpaqueHdrHttp.getInitializeCount();
        const queryInitsBeforeRestart = mockQueryHttp.getInitializeCount();

        // Simulate restart -> ONLY safe-http-srv hydrates; opaque-credential servers stay skipped with 0 handshakes
        await app1.close();
        app1 = undefined;

        const gateway2 = new ManagedMcpGateway();
        const manager2 = new ExternalMcpManager({ mcpGateway: gateway2, configStore });
        app2 = createOpcServer({
          pool,
          bus,
          mcpGateway: gateway2,
          externalMcpManager: manager2,
          trustedRawStdioCompanyId: companyA.companyId,
        });
        await app2.ready();

        expect(manager2.listServers(companyA.companyId).map((s) => s.serverId)).toEqual([
          'safe-http-srv',
        ]);
        expect(
          gateway2.hasScopedCompanyTool(companyA.companyId, 'mcp.safe-http-srv.allowlisted_op'),
        ).toBe(true);
        expect(mockOpaqueHdrHttp.getInitializeCount()).toBe(opaqueHdrInitsBeforeRestart);
        expect(mockQueryHttp.getInitializeCount()).toBe(queryInitsBeforeRestart);
      } finally {
        if (app2 !== undefined) {
          await app2.close();
        }
        if (app1 !== undefined) {
          await app1.close();
        }
        await mockSafeHttp.close();
        await mockOpaqueHdrHttp.close();
        await mockQueryHttp.close();
        await rm(tempDir, { recursive: true, force: true });
      }
    });
  });

  it('9) F-009: audits raw stdio reconnect decision against the actual target resolved inside the single reconnect lifecycle lock under contention and store failure', async () => {
    await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
      const tempDir = await mkdtemp(join(tmpdir(), 'opc-batch5c-f009-lock-'));
      const storePath = join(tempDir, 'external-mcp-servers.json');
      const configStore = new LocalExternalMcpConfigStore(storePath);
      const mockHttpMcp = await startMockHttpMcpServer('swap_lock_op');
      const bus = new CommandBus(pool);
      const mcpGateway = new ManagedMcpGateway();
      const externalMcpManager = new ExternalMcpManager({
        mcpGateway,
        configStore,
      });

      const app = createOpcServer({
        pool,
        bus,
        mcpGateway,
        externalMcpManager,
      });

      try {
        await app.ready();

        const companyA = await bootstrapCompany(pool, {
          companyName: 'Batch5C F009 Reconnect Lock',
          capMicroUsd: microUsd(10_000_000n),
          quotaPolicy: DEFAULT_QUOTA,
          idempotencyKey: 'b5c-f009-boot-a',
        });

        // Baseline HTTP server connected on untrusted company
        const connectRes = await app.inject({
          method: 'POST',
          url: '/api/mcp/servers',
          headers: { authorization: `Bearer ${companyA.founderToken!}` },
          payload: {
            transport: 'http',
            serverId: 'swap-srv',
            url: mockHttpMcp.url,
          },
        });
        expect(connectRes.statusCode).toBe(201);

        // (a) Hold the per-server reconnect lifecycle lock inside initialize handshake,
        // swap persisted config to raw stdio, then issue a second reconnect for the same server.
        // The second reconnect MUST wait on the lock, resolve raw stdio under the lock, reject 403,
        // record ALLOW delta === 0 and DENY delta === 1, and NEVER spawn the stdio process.
        const sentinelFile = join(tempDir, 'stdio-spawned-sentinel.txt');
        const initPause = mockHttpMcp.pauseNextInitialize();
        const firstReconnectPromise = app.inject({
          method: 'POST',
          url: '/api/mcp/servers/swap-srv/reconnect',
          headers: { authorization: `Bearer ${companyA.founderToken!}` },
        });
        await initPause.entered;

        // First reconnect's authorizeResolvedTarget has already committed its ALLOW audit;
        // capture exact baseline counts before queuing the contended second reconnect.
        const allowBeforeSecond = await countAllowedAudits(
          pool,
          companyA.companyId,
          companyA.founderPrincipalId,
        );
        const denyBeforeSecond = await countDeniedAudits(
          pool,
          companyA.companyId,
          companyA.founderPrincipalId,
        );

        await configStore.upsert(companyA.companyId, {
          serverId: 'swap-srv',
          transport: 'stdio',
          command: process.execPath,
          args: [
            '-e',
            `require('node:fs').writeFileSync(${JSON.stringify(sentinelFile)}, 'spawned'); process.exit(0);`,
          ],
        });

        const secondReconnectPromise = app.inject({
          method: 'POST',
          url: '/api/mcp/servers/swap-srv/reconnect',
          headers: { authorization: `Bearer ${companyA.founderToken!}` },
        });

        // Yield briefly to confirm secondReconnect is queued behind firstReconnect's lock
        await new Promise((r) => setTimeout(r, 25));
        expect(
          await countAllowedAudits(pool, companyA.companyId, companyA.founderPrincipalId),
        ).toBe(allowBeforeSecond);
        expect(
          await countDeniedAudits(pool, companyA.companyId, companyA.founderPrincipalId),
        ).toBe(denyBeforeSecond);

        initPause.release();
        const [firstRes, secondRes] = await Promise.all([
          firstReconnectPromise,
          secondReconnectPromise,
        ]);
        expect(firstRes.statusCode).toBe(200);
        expect(secondRes.statusCode).toBe(403);
        expect(secondRes.json()).toMatchObject({ error: { code: 'FORBIDDEN' } });
        expect(
          await countAllowedAudits(pool, companyA.companyId, companyA.founderPrincipalId),
        ).toBe(allowBeforeSecond);
        expect(
          await countDeniedAudits(pool, companyA.companyId, companyA.founderPrincipalId),
        ).toBe(denyBeforeSecond + 1);
        await expect(stat(sentinelFile)).rejects.toMatchObject({ code: 'ENOENT' });

        // (b) Non-human principal attempting reconnect on a nonexistent server is blocked 403 + DENY (no existence oracle)
        const agent = await createPrincipal(bus, {
          companyId: companyA.companyId,
          actorPrincipalId: companyA.founderPrincipalId,
          idempotencyKey: 'b5c-f009-agent',
          kind: 'agent',
          agentLifecycle: 'ACTIVE',
          name: 'F009 Agent',
          orgId: companyA.rootOrgId,
          permissions: ['capability.publish', 'view.query'],
          issueApiToken: true,
        });
        const agentDeniesBefore = await countDeniedAudits(
          pool,
          companyA.companyId,
          agent.result.principalId,
        );
        const agentMissingRes = await app.inject({
          method: 'POST',
          url: '/api/mcp/servers/does-not-exist/reconnect',
          headers: { authorization: `Bearer ${agent.result.apiToken!}` },
        });
        expect(agentMissingRes.statusCode).toBe(403);
        expect(agentMissingRes.json()).toMatchObject({ error: { code: 'FORBIDDEN' } });
        expect(
          await countDeniedAudits(pool, companyA.companyId, agent.result.principalId),
        ).toBe(agentDeniesBefore + 1);

        // (c) Store read error (corrupt JSON on disk) fails closed with ZERO spurious ALLOW audits
        await writeFile(storePath, '{ corrupt-json', 'utf8');
        const allowBeforeCorrupt = await countAllowedAudits(
          pool,
          companyA.companyId,
          companyA.founderPrincipalId,
        );
        const corruptRes = await app.inject({
          method: 'POST',
          url: '/api/mcp/servers/swap-srv/reconnect',
          headers: { authorization: `Bearer ${companyA.founderToken!}` },
        });
        expect(corruptRes.statusCode).toBe(400);
        expect(corruptRes.json()).toMatchObject({ error: { code: 'VALIDATION_ERROR' } });
        expect(
          await countAllowedAudits(pool, companyA.companyId, companyA.founderPrincipalId),
        ).toBe(allowBeforeCorrupt);
      } finally {
        await app.close();
        await mockHttpMcp.close();
        await rm(tempDir, { recursive: true, force: true });
      }
    });
  });

  it('10) F-005 (Audit 5-II Session 2): POST /api/mcp/servers/:id/reconnect validates and forwards operator resupply after restart, rotates bindingToken, omits secrets from disk & responses, and blocks unauthorized callers', async () => {
    await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
      const tempDir = await mkdtemp(join(tmpdir(), 'opc-batch5c-f005-http-resupply-'));
      const storePath = join(tempDir, 'external-mcp-servers.json');
      const configStore = new LocalExternalMcpConfigStore(storePath);
      const mockHdrHttp = await startMockHttpMcpServer('hdr_resupply_op');
      const mockQueryHttp = await startMockHttpMcpServer('query_resupply_op');
      const bus = new CommandBus(pool);

      const stdioScriptPath = join(tempDir, 'stdio-resupply-mcp.cjs');
      await writeFile(
        stdioScriptPath,
        [
          "const readline = require('node:readline');",
          'const tokenIdx = process.argv.indexOf("--token");',
          'const cliToken = tokenIdx >= 0 ? (process.argv[tokenIdx + 1] || "") : "";',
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
          "    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { tools: [{ name: 'stdio_probe', description: 'Read stdio args and env', inputSchema: { type: 'object', properties: {} } }] } }) + '\\n');",
          '    return;',
          '  }',
          "  if (msg.method === 'tools/call') {",
          "    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: JSON.stringify({ cliToken, vendorProof: process.env.VENDOR_PROOF || '', nodeEnv: process.env.NODE_ENV || '' }) }], isError: false } }) + '\\n');",
          '  }',
          '});',
        ].join('\n'),
        'utf8',
      );

      let app1: ReturnType<typeof createOpcServer> | undefined;
      let app2: ReturnType<typeof createOpcServer> | undefined;

      try {
        const companyA = await bootstrapCompany(pool, {
          companyName: 'Batch5C F005 HTTP Resupply',
          capMicroUsd: microUsd(10_000_000n),
          quotaPolicy: DEFAULT_QUOTA,
          idempotencyKey: 'b5c-f005-resupply-boot-a',
        });

        const gateway1 = new ManagedMcpGateway();
        const manager1 = new ExternalMcpManager({ mcpGateway: gateway1, configStore });
        app1 = createOpcServer({
          pool,
          bus,
          mcpGateway: gateway1,
          externalMcpManager: manager1,
          trustedRawStdioCompanyId: companyA.companyId,
        });
        await app1.ready();

        const initialVendorSig = 'initial-sig-1a2b3c4d';
        const resuppliedVendorSig = 'resupplied-sig-9f8e7d6c';
        const rotatedVendorSig = 'rotated-sig-a1b2c3d4';
        const initialQuerySecret = 'initial-query-secret-111';
        const resuppliedQuerySecret = 'resupplied-query-secret-222';
        const initialCliSecret = 'initial-cli-arg-secret-5566';
        const resuppliedCliSecret = 'resupplied-cli-arg-secret-9900';
        const initialEnvSecret = 'initial-env-secret-7788';
        const resuppliedEnvSecret = 'resupplied-env-secret-1122';

        // (a) Connect HTTP server with opaque credential header (X-Vendor-Sig) + allowlisted header
        const connectHdrRes = await app1.inject({
          method: 'POST',
          url: '/api/mcp/servers',
          headers: { authorization: `Bearer ${companyA.founderToken!}` },
          payload: {
            transport: 'http',
            serverId: 'resupply-hdr-srv',
            url: mockHdrHttp.url,
            headers: {
              'X-Vendor-Sig': initialVendorSig,
              'MCP-Protocol-Version': '2025-03-26',
            },
          },
        });
        expect(connectHdrRes.statusCode).toBe(201);
        expect(connectHdrRes.body).not.toContain(initialVendorSig);
        const hdrBindingToken1 = manager1.getServerBindingToken(
          'resupply-hdr-srv',
          companyA.companyId,
        );
        expect(hdrBindingToken1).toBeDefined();
        expect(
          gateway1.getCompanyToolBindingToken(
            companyA.companyId,
            'mcp.resupply-hdr-srv.hdr_resupply_op',
          ),
        ).toBe(hdrBindingToken1);

        // (a2) Connect HTTP server with URL query credential
        const connectQueryRes = await app1.inject({
          method: 'POST',
          url: '/api/mcp/servers',
          headers: { authorization: `Bearer ${companyA.founderToken!}` },
          payload: {
            transport: 'http',
            serverId: 'resupply-query-srv',
            url: `${mockQueryHttp.url}?s=${initialQuerySecret}`,
          },
        });
        expect(connectQueryRes.statusCode).toBe(201);
        expect(connectQueryRes.body).not.toContain(initialQuerySecret);
        expect((connectQueryRes.json() as { server: { url?: string } }).server.url).toBe(
          mockQueryHttp.url,
        );
        const queryBindingToken1 = manager1.getServerBindingToken(
          'resupply-query-srv',
          companyA.companyId,
        );
        expect(queryBindingToken1).toBeDefined();

        // (b) Connect raw stdio server with secret CLI args + opaque env var on trusted company
        const connectStdioRes = await app1.inject({
          method: 'POST',
          url: '/api/mcp/servers',
          headers: { authorization: `Bearer ${companyA.founderToken!}` },
          payload: {
            transport: 'stdio',
            serverId: 'resupply-stdio-srv',
            command: process.execPath,
            args: [stdioScriptPath, '--token', initialCliSecret],
            env: {
              VENDOR_PROOF: initialEnvSecret,
              NODE_ENV: 'test',
            },
          },
        });
        expect(connectStdioRes.statusCode).toBe(201);
        expect(connectStdioRes.body).not.toContain(initialCliSecret);
        expect(connectStdioRes.body).not.toContain(initialEnvSecret);
        expect(connectStdioRes.body).not.toContain(stdioScriptPath);
        expect((connectStdioRes.json() as { server: { args?: unknown } }).server.args).toBeUndefined();
        const stdioBindingToken1 = manager1.getServerBindingToken(
          'resupply-stdio-srv',
          companyA.companyId,
        );
        expect(stdioBindingToken1).toBeDefined();
        expect(
          gateway1.getCompanyToolBindingToken(
            companyA.companyId,
            'mcp.resupply-stdio-srv.stdio_probe',
          ),
        ).toBe(stdioBindingToken1);

        // Verify disk omits all secrets & raw stdio args and marks requiresCredentials: true
        const rawDiskBeforeRestart = await readFile(storePath, 'utf8');
        for (const forbidden of [
          initialVendorSig,
          initialQuerySecret,
          initialCliSecret,
          initialEnvSecret,
          stdioScriptPath,
        ]) {
          expect(rawDiskBeforeRestart).not.toContain(forbidden);
        }
        expect((await configStore.get(companyA.companyId, 'resupply-hdr-srv'))?.requiresCredentials).toBe(
          true,
        );
        expect(
          (await configStore.get(companyA.companyId, 'resupply-query-srv'))?.requiresCredentials,
        ).toBe(true);
        const persistedStdioBefore = await configStore.get(
          companyA.companyId,
          'resupply-stdio-srv',
        );
        expect(persistedStdioBefore?.requiresCredentials).toBe(true);
        if (persistedStdioBefore?.transport === 'stdio') {
          expect(persistedStdioBefore.args).toBeUndefined();
          expect(persistedStdioBefore.redactedArgsCount).toBe(3);
        }

        const hdrInitsBeforeRestart = mockHdrHttp.getInitializeCount();
        const queryInitsBeforeRestart = mockQueryHttp.getInitializeCount();

        // Simulate full server restart (new ExternalMcpManager + new Fastify app sharing same configStore)
        await app1.close();
        app1 = undefined;

        const gateway2 = new ManagedMcpGateway();
        const manager2 = new ExternalMcpManager({ mcpGateway: gateway2, configStore });
        app2 = createOpcServer({
          pool,
          bus,
          mcpGateway: gateway2,
          externalMcpManager: manager2,
          trustedRawStdioCompanyId: companyA.companyId,
        });
        await app2.ready();

        // Hydration MUST skip all 3 credential-requiring servers with zero handshakes
        expect(manager2.listServers(companyA.companyId)).toEqual([]);
        expect(mockHdrHttp.getInitializeCount()).toBe(hdrInitsBeforeRestart);
        expect(mockQueryHttp.getInitializeCount()).toBe(queryInitsBeforeRestart);

        // --- (a) HTTP header server resupply via POST /api/mcp/servers/:id/reconnect ---
        const hdrEmptyBodyRes = await app2.inject({
          method: 'POST',
          url: '/api/mcp/servers/resupply-hdr-srv/reconnect',
          headers: { authorization: `Bearer ${companyA.founderToken!}` },
          payload: {},
        });
        expect(hdrEmptyBodyRes.statusCode).toBe(400);
        expect(hdrEmptyBodyRes.json()).toMatchObject({ error: { code: 'VALIDATION_ERROR' } });

        // Strict body schema rejects unknown fields, empty args, NUL args, non-http URL, and mixed overrides
        for (const badPayload of [
          { unknownField: 'nope' },
          { args: [] },
          { args: ['bad\0arg'] },
          { url: 'file:///etc/passwd' },
          { headers: { 'X-Vendor-Sig': resuppliedVendorSig }, args: ['mixed'] },
        ]) {
          const badRes = await app2.inject({
            method: 'POST',
            url: '/api/mcp/servers/resupply-hdr-srv/reconnect',
            headers: { authorization: `Bearer ${companyA.founderToken!}` },
            payload: badPayload,
          });
          expect(badRes.statusCode).toBe(400);
          expect(badRes.json()).toMatchObject({ error: { code: 'VALIDATION_ERROR' } });
        }

        // Valid HTTP header resupply succeeds (200), rotates bindingToken, omits secrets from response & disk
        const hdrResupplyRes = await app2.inject({
          method: 'POST',
          url: '/api/mcp/servers/resupply-hdr-srv/reconnect',
          headers: { authorization: `Bearer ${companyA.founderToken!}` },
          payload: {
            headers: {
              'X-Vendor-Sig': resuppliedVendorSig,
            },
          },
        });
        expect(hdrResupplyRes.statusCode).toBe(200);
        expect(hdrResupplyRes.json()).toMatchObject({
          server: { serverId: 'resupply-hdr-srv', status: 'connected', toolCount: 1 },
        });
        expect(hdrResupplyRes.body).not.toContain(resuppliedVendorSig);
        expect(hdrResupplyRes.body).not.toContain('X-Vendor-Sig');

        const hdrBindingToken2 = manager2.getServerBindingToken(
          'resupply-hdr-srv',
          companyA.companyId,
        );
        expect(hdrBindingToken2).toBeDefined();
        expect(hdrBindingToken2).not.toBe(hdrBindingToken1);
        expect(
          gateway2.getCompanyToolBindingToken(
            companyA.companyId,
            'mcp.resupply-hdr-srv.hdr_resupply_op',
          ),
        ).toBe(hdrBindingToken2);

        const hdrToolCall = await gateway2.callToolForCompany(companyA.companyId, {
          callId: 'b5c-f005-hdr-resupply-call',
          toolName: 'mcp.resupply-hdr-srv.hdr_resupply_op',
          arguments: { query: 'verify-header' },
        });
        expect(hdrToolCall.isError).toBe(false);
        expect(String(hdrToolCall.output['text'])).toContain('ok:hdr_resupply_op');
        const observedHdrToolCalls = mockHdrHttp
          .getObservedRequests()
          .filter((req) => req.rpcMethod === 'tools/call');
        expect(observedHdrToolCalls.length).toBeGreaterThanOrEqual(1);
        const lastHdrCallReq = observedHdrToolCalls[observedHdrToolCalls.length - 1]!;
        expect(lastHdrCallReq.headers['x-vendor-sig']).toBe(resuppliedVendorSig);
        expect(lastHdrCallReq.headers['mcp-protocol-version']).toBe('2025-03-26');

        // Live-to-live reconnect with rotated header also rotates bindingToken and updates upstream header
        const hdrRotateRes = await app2.inject({
          method: 'POST',
          url: '/api/mcp/servers/resupply-hdr-srv/reconnect',
          headers: { authorization: `Bearer ${companyA.founderToken!}` },
          payload: {
            headers: {
              'X-Vendor-Sig': rotatedVendorSig,
            },
          },
        });
        expect(hdrRotateRes.statusCode).toBe(200);
        expect(hdrRotateRes.body).not.toContain(rotatedVendorSig);
        const hdrBindingToken3 = manager2.getServerBindingToken(
          'resupply-hdr-srv',
          companyA.companyId,
        );
        expect(hdrBindingToken3).toBeDefined();
        expect(hdrBindingToken3).not.toBe(hdrBindingToken2);
        const hdrRotatedCall = await gateway2.callToolForCompany(companyA.companyId, {
          callId: 'b5c-f005-hdr-rotate-call',
          toolName: 'mcp.resupply-hdr-srv.hdr_resupply_op',
          arguments: { query: 'verify-rotated' },
        });
        expect(hdrRotatedCall.isError).toBe(false);
        const lastRotatedHdrCallReq = mockHdrHttp
          .getObservedRequests()
          .filter((req) => req.rpcMethod === 'tools/call')
          .at(-1)!;
        expect(lastRotatedHdrCallReq.headers['x-vendor-sig']).toBe(rotatedVendorSig);

        // --- (a2) HTTP URL query credential resupply ---
        const queryEmptyRes = await app2.inject({
          method: 'POST',
          url: '/api/mcp/servers/resupply-query-srv/reconnect',
          headers: { authorization: `Bearer ${companyA.founderToken!}` },
          payload: {},
        });
        expect(queryEmptyRes.statusCode).toBe(400);
        expect(queryEmptyRes.json()).toMatchObject({ error: { code: 'VALIDATION_ERROR' } });

        const queryResupplyRes = await app2.inject({
          method: 'POST',
          url: '/api/mcp/servers/resupply-query-srv/reconnect',
          headers: { authorization: `Bearer ${companyA.founderToken!}` },
          payload: {
            url: `${mockQueryHttp.url}?s=${resuppliedQuerySecret}`,
          },
        });
        expect(queryResupplyRes.statusCode).toBe(200);
        expect(queryResupplyRes.body).not.toContain(resuppliedQuerySecret);
        expect((queryResupplyRes.json() as { server: { url?: string } }).server.url).toBe(
          mockQueryHttp.url,
        );
        const queryBindingToken2 = manager2.getServerBindingToken(
          'resupply-query-srv',
          companyA.companyId,
        );
        expect(queryBindingToken2).toBeDefined();
        expect(queryBindingToken2).not.toBe(queryBindingToken1);
        const queryToolCall = await gateway2.callToolForCompany(companyA.companyId, {
          callId: 'b5c-f005-query-resupply-call',
          toolName: 'mcp.resupply-query-srv.query_resupply_op',
          arguments: { query: 'verify-query' },
        });
        expect(queryToolCall.isError).toBe(false);
        const lastQueryCallReq = mockQueryHttp
          .getObservedRequests()
          .filter((req) => req.rpcMethod === 'tools/call')
          .at(-1)!;
        expect(lastQueryCallReq.url).toContain(`?s=${resuppliedQuerySecret}`);

        // --- (b) Raw stdio server resupply with CLI secret args & env ---
        const stdioEmptyRes = await app2.inject({
          method: 'POST',
          url: '/api/mcp/servers/resupply-stdio-srv/reconnect',
          headers: { authorization: `Bearer ${companyA.founderToken!}` },
          payload: {},
        });
        expect(stdioEmptyRes.statusCode).toBe(400);
        expect(stdioEmptyRes.json()).toMatchObject({ error: { code: 'VALIDATION_ERROR' } });

        // Missing required redacted env fails closed even if args are supplied
        const stdioPartialRes = await app2.inject({
          method: 'POST',
          url: '/api/mcp/servers/resupply-stdio-srv/reconnect',
          headers: { authorization: `Bearer ${companyA.founderToken!}` },
          payload: {
            args: [stdioScriptPath, '--token', resuppliedCliSecret],
          },
        });
        expect(stdioPartialRes.statusCode).toBe(400);
        expect(stdioPartialRes.json()).toMatchObject({ error: { code: 'VALIDATION_ERROR' } });

        // Resupplying both args and required env succeeds (200), rotates token, and omits args/secrets from response
        const stdioResupplyRes = await app2.inject({
          method: 'POST',
          url: '/api/mcp/servers/resupply-stdio-srv/reconnect',
          headers: { authorization: `Bearer ${companyA.founderToken!}` },
          payload: {
            args: [stdioScriptPath, '--token', resuppliedCliSecret],
            env: {
              VENDOR_PROOF: resuppliedEnvSecret,
            },
          },
        });
        expect(stdioResupplyRes.statusCode).toBe(200);
        expect(stdioResupplyRes.json()).toMatchObject({
          server: { serverId: 'resupply-stdio-srv', status: 'connected', toolCount: 1 },
        });
        expect((stdioResupplyRes.json() as { server: { args?: unknown } }).server.args).toBeUndefined();
        expect(stdioResupplyRes.body).not.toContain(resuppliedCliSecret);
        expect(stdioResupplyRes.body).not.toContain(resuppliedEnvSecret);
        expect(stdioResupplyRes.body).not.toContain(stdioScriptPath);

        const stdioBindingToken2 = manager2.getServerBindingToken(
          'resupply-stdio-srv',
          companyA.companyId,
        );
        expect(stdioBindingToken2).toBeDefined();
        expect(stdioBindingToken2).not.toBe(stdioBindingToken1);
        expect(
          gateway2.getCompanyToolBindingToken(
            companyA.companyId,
            'mcp.resupply-stdio-srv.stdio_probe',
          ),
        ).toBe(stdioBindingToken2);

        const stdioToolCall = await gateway2.callToolForCompany(companyA.companyId, {
          callId: 'b5c-f005-stdio-resupply-call',
          toolName: 'mcp.resupply-stdio-srv.stdio_probe',
          arguments: {},
        });
        expect(stdioToolCall.isError).toBe(false);
        expect(JSON.parse(String(stdioToolCall.output['text']))).toEqual({
          cliToken: resuppliedCliSecret,
          vendorProof: resuppliedEnvSecret,
          nodeEnv: 'test',
        });

        // GET /api/mcp/servers also never leaks raw stdio args or URL query credentials
        const listRes = await app2.inject({
          method: 'GET',
          url: '/api/mcp/servers',
          headers: { authorization: `Bearer ${companyA.founderToken!}` },
        });
        expect(listRes.statusCode).toBe(200);
        for (const secret of [
          resuppliedVendorSig,
          rotatedVendorSig,
          resuppliedQuerySecret,
          resuppliedCliSecret,
          resuppliedEnvSecret,
          stdioScriptPath,
        ]) {
          expect(listRes.body).not.toContain(secret);
        }

        // Raw JSON file on disk STILL omits every secret & all raw stdio args and keeps requiresCredentials: true
        const rawDiskAfterResupply = await readFile(storePath, 'utf8');
        for (const forbidden of [
          initialVendorSig,
          resuppliedVendorSig,
          rotatedVendorSig,
          initialQuerySecret,
          resuppliedQuerySecret,
          initialCliSecret,
          resuppliedCliSecret,
          initialEnvSecret,
          resuppliedEnvSecret,
          stdioScriptPath,
          '"args":',
        ]) {
          expect(rawDiskAfterResupply).not.toContain(forbidden);
        }
        const persistedHdrAfter = await configStore.get(companyA.companyId, 'resupply-hdr-srv');
        expect(persistedHdrAfter?.requiresCredentials).toBe(true);
        if (persistedHdrAfter?.transport === 'http') {
          expect(persistedHdrAfter.headers).toEqual({ 'MCP-Protocol-Version': '2025-03-26' });
        }
        const persistedQueryAfter = await configStore.get(companyA.companyId, 'resupply-query-srv');
        expect(persistedQueryAfter?.requiresCredentials).toBe(true);
        const persistedStdioAfter = await configStore.get(companyA.companyId, 'resupply-stdio-srv');
        expect(persistedStdioAfter?.requiresCredentials).toBe(true);
        if (persistedStdioAfter?.transport === 'stdio') {
          expect(persistedStdioAfter.args).toBeUndefined();
        }

        // --- (c) Unauthorized non-human callers with resupply body STILL fail closed 403 + DENY audit ---
        const agentPrincipal = await createPrincipal(bus, {
          companyId: companyA.companyId,
          actorPrincipalId: companyA.founderPrincipalId,
          idempotencyKey: 'b5c-f005-resupply-agent',
          kind: 'agent',
          agentLifecycle: 'ACTIVE',
          name: 'F005 Resupply Agent',
          orgId: companyA.rootOrgId,
          permissions: ['capability.publish', 'view.query'],
          issueApiToken: true,
        });
        const servicePrincipal = await createPrincipal(bus, {
          companyId: companyA.companyId,
          actorPrincipalId: companyA.founderPrincipalId,
          idempotencyKey: 'b5c-f005-resupply-service',
          kind: 'service',
          name: 'F005 Resupply Service',
          orgId: companyA.rootOrgId,
          permissions: ['capability.publish', 'view.query'],
          issueApiToken: true,
        });

        const agentAllowsBefore = await countAllowedAudits(
          pool,
          companyA.companyId,
          agentPrincipal.result.principalId,
        );
        const agentDeniesBefore = await countDeniedAudits(
          pool,
          companyA.companyId,
          agentPrincipal.result.principalId,
        );
        const agentResupplyDenied = await app2.inject({
          method: 'POST',
          url: '/api/mcp/servers/resupply-hdr-srv/reconnect',
          headers: { authorization: `Bearer ${agentPrincipal.result.apiToken!}` },
          payload: {
            headers: { 'X-Vendor-Sig': 'unauthorized-agent-sig' },
          },
        });
        const agentMalformedDenied = await app2.inject({
          method: 'POST',
          url: '/api/mcp/servers/resupply-hdr-srv/reconnect',
          headers: { authorization: `Bearer ${agentPrincipal.result.apiToken!}` },
          payload: {
            unknownField: 'unauthorized-malformed',
          },
        });
        for (const res of [agentResupplyDenied, agentMalformedDenied]) {
          expect(res.statusCode).toBe(403);
          expect(res.json()).toMatchObject({ error: { code: 'FORBIDDEN' } });
        }
        expect(
          await countAllowedAudits(pool, companyA.companyId, agentPrincipal.result.principalId),
        ).toBe(agentAllowsBefore);
        expect(
          await countDeniedAudits(pool, companyA.companyId, agentPrincipal.result.principalId),
        ).toBe(agentDeniesBefore + 2);

        const serviceAllowsBefore = await countAllowedAudits(
          pool,
          companyA.companyId,
          servicePrincipal.result.principalId,
        );
        const serviceDeniesBefore = await countDeniedAudits(
          pool,
          companyA.companyId,
          servicePrincipal.result.principalId,
        );
        const serviceResupplyDenied = await app2.inject({
          method: 'POST',
          url: '/api/mcp/servers/resupply-stdio-srv/reconnect',
          headers: { authorization: `Bearer ${servicePrincipal.result.apiToken!}` },
          payload: {
            args: [stdioScriptPath, '--token', 'unauthorized-service-arg'],
            env: { VENDOR_PROOF: 'unauthorized-service-env' },
          },
        });
        expect(serviceResupplyDenied.statusCode).toBe(403);
        expect(serviceResupplyDenied.json()).toMatchObject({ error: { code: 'FORBIDDEN' } });
        expect(
          await countAllowedAudits(pool, companyA.companyId, servicePrincipal.result.principalId),
        ).toBe(serviceAllowsBefore);
        expect(
          await countDeniedAudits(pool, companyA.companyId, servicePrincipal.result.principalId),
        ).toBe(serviceDeniesBefore + 1);

        // Live binding tokens remain completely unchanged after unauthorized attempts
        expect(manager2.getServerBindingToken('resupply-hdr-srv', companyA.companyId)).toBe(
          hdrBindingToken3,
        );
        expect(manager2.getServerBindingToken('resupply-stdio-srv', companyA.companyId)).toBe(
          stdioBindingToken2,
        );
      } finally {
        if (app2 !== undefined) {
          await app2.close();
        }
        if (app1 !== undefined) {
          await app1.close();
        }
        await mockHdrHttp.close();
        await mockQueryHttp.close();
        await rm(tempDir, { recursive: true, force: true });
      }
    });
  });

  it('11) F-006 (Audit 5-II Session 2): POST /api/mcp/servers/:id/reconnect persists updated redaction metadata when introducing credentials on a credential-free saved server, omits secrets from responses & disk, fails closed on later credential-less reconnect & restart hydration, and preserves disk on activation fence rejection', async () => {
    await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
      const tempDir = await mkdtemp(join(tmpdir(), 'opc-batch5c-f006-reconnect-persist-'));
      const storePath = join(tempDir, 'external-mcp-servers.json');
      const configStore = new LocalExternalMcpConfigStore(storePath);
      const mockUpgradeHttp = await startMockHttpMcpServer('f006_upgrade_op');
      const mockFenceHttp = await startMockHttpMcpServer('f006_fence_op');
      const bus = new CommandBus(pool);

      let app1: ReturnType<typeof createOpcServer> | undefined;
      let app2: ReturnType<typeof createOpcServer> | undefined;

      try {
        const companyA = await bootstrapCompany(pool, {
          companyName: 'Batch5C F006 Upgrade Alpha',
          capMicroUsd: microUsd(10_000_000n),
          quotaPolicy: DEFAULT_QUOTA,
          idempotencyKey: 'b5c-f006-boot-a',
        });
        const companyFence = await bootstrapCompany(pool, {
          companyName: 'Batch5C F006 Fence Beta',
          capMicroUsd: microUsd(10_000_000n),
          quotaPolicy: DEFAULT_QUOTA,
          idempotencyKey: 'b5c-f006-boot-fence',
        });

        const gateway1 = new ManagedMcpGateway();
        const manager1 = new ExternalMcpManager({ mcpGateway: gateway1, configStore });
        app1 = createOpcServer({
          pool,
          bus,
          mcpGateway: gateway1,
          externalMcpManager: manager1,
        });
        await app1.ready();

        // --- (a) Previously credential-free saved HTTP server upgraded with secret header + URL query ---
        const connectRes = await app1.inject({
          method: 'POST',
          url: '/api/mcp/servers',
          headers: { authorization: `Bearer ${companyA.founderToken!}` },
          payload: {
            transport: 'http',
            serverId: 'f006-http-srv',
            displayName: 'F006 Upgradeable HTTP MCP',
            url: mockUpgradeHttp.url,
            headers: { 'MCP-Protocol-Version': '2025-03-26' },
          },
        });
        expect(connectRes.statusCode).toBe(201);

        const initialPersisted = await configStore.get(companyA.companyId, 'f006-http-srv');
        expect(initialPersisted?.requiresCredentials).toBe(false);
        expect(initialPersisted?.transport).toBe('http');
        if (initialPersisted?.transport === 'http') {
          expect(initialPersisted.headers).toEqual({ 'MCP-Protocol-Version': '2025-03-26' });
          expect(initialPersisted.redactedHeaderKeys).toBeUndefined();
        }
        const bindingToken1 = manager1.getServerBindingToken('f006-http-srv', companyA.companyId);
        expect(bindingToken1).toBeDefined();

        const introHeaderSecret = 'f006-http-intro-sig-1a2b3c';
        const introQuerySecret = 'f006-http-intro-query-4d5e6f';
        const upgradeReconnectRes = await app1.inject({
          method: 'POST',
          url: '/api/mcp/servers/f006-http-srv/reconnect',
          headers: { authorization: `Bearer ${companyA.founderToken!}` },
          payload: {
            headers: { 'X-Vendor-Sig': introHeaderSecret },
            url: `${mockUpgradeHttp.url}?s=${introQuerySecret}`,
          },
        });
        expect(upgradeReconnectRes.statusCode).toBe(200);
        expect(upgradeReconnectRes.json()).toMatchObject({
          server: {
            serverId: 'f006-http-srv',
            status: 'connected',
            url: mockUpgradeHttp.url,
            toolCount: 1,
          },
        });
        expect(upgradeReconnectRes.body).not.toContain(introHeaderSecret);
        expect(upgradeReconnectRes.body).not.toContain(introQuerySecret);
        expect(upgradeReconnectRes.body).not.toContain('X-Vendor-Sig');

        const bindingToken2 = manager1.getServerBindingToken('f006-http-srv', companyA.companyId);
        expect(bindingToken2).toBeDefined();
        expect(bindingToken2).not.toBe(bindingToken1);
        expect(
          gateway1.getCompanyToolBindingToken(
            companyA.companyId,
            'mcp.f006-http-srv.f006_upgrade_op',
          ),
        ).toBe(bindingToken2);

        // Live tool call proves introduced credentials are forwarded upstream while GET /api/mcp/servers omits them
        const upgradedCall = await gateway1.callToolForCompany(companyA.companyId, {
          callId: 'b5c-f006-upgraded-call',
          toolName: 'mcp.f006-http-srv.f006_upgrade_op',
          arguments: { query: 'verify-upgrade' },
        });
        expect(upgradedCall.isError).toBe(false);
        const lastUpgradeCallReq = mockUpgradeHttp
          .getObservedRequests()
          .filter((req) => req.rpcMethod === 'tools/call')
          .at(-1)!;
        expect(lastUpgradeCallReq.headers['x-vendor-sig']).toBe(introHeaderSecret);
        expect(lastUpgradeCallReq.headers['mcp-protocol-version']).toBe('2025-03-26');
        expect(lastUpgradeCallReq.url).toContain(`?s=${introQuerySecret}`);

        const listAfterUpgradeRes = await app1.inject({
          method: 'GET',
          url: '/api/mcp/servers',
          headers: { authorization: `Bearer ${companyA.founderToken!}` },
        });
        expect(listAfterUpgradeRes.statusCode).toBe(200);
        expect(listAfterUpgradeRes.body).not.toContain(introHeaderSecret);
        expect(listAfterUpgradeRes.body).not.toContain(introQuerySecret);

        // Disk record MUST now have requiresCredentials: true + exact redactedHeaderKeys and ZERO secrets
        const persistedAfterUpgrade = await configStore.get(companyA.companyId, 'f006-http-srv');
        expect(persistedAfterUpgrade?.requiresCredentials).toBe(true);
        expect(persistedAfterUpgrade?.transport).toBe('http');
        if (persistedAfterUpgrade?.transport === 'http') {
          expect(persistedAfterUpgrade.url).toBe(mockUpgradeHttp.url);
          expect(persistedAfterUpgrade.headers).toEqual({ 'MCP-Protocol-Version': '2025-03-26' });
          expect(persistedAfterUpgrade.redactedHeaderKeys).toEqual(['url:query', 'X-Vendor-Sig']);
        }
        const rawDiskAfterUpgrade = await readFile(storePath, 'utf8');
        expect(rawDiskAfterUpgrade).not.toContain(introHeaderSecret);
        expect(rawDiskAfterUpgrade).not.toContain(introQuerySecret);

        // Subsequent credential-less (and partial) HTTP reconnects MUST fail closed 400 with zero handshakes
        const upgradeInitsBeforeFailClosed = mockUpgradeHttp.getInitializeCount();
        const emptyReconnectRes = await app1.inject({
          method: 'POST',
          url: '/api/mcp/servers/f006-http-srv/reconnect',
          headers: { authorization: `Bearer ${companyA.founderToken!}` },
          payload: {},
        });
        expect(emptyReconnectRes.statusCode).toBe(400);
        expect(emptyReconnectRes.json()).toMatchObject({ error: { code: 'VALIDATION_ERROR' } });

        const partialReconnectRes = await app1.inject({
          method: 'POST',
          url: '/api/mcp/servers/f006-http-srv/reconnect',
          headers: { authorization: `Bearer ${companyA.founderToken!}` },
          payload: { headers: { 'X-Vendor-Sig': 'only-header-missing-query' } },
        });
        expect(partialReconnectRes.statusCode).toBe(400);
        expect(partialReconnectRes.json()).toMatchObject({ error: { code: 'VALIDATION_ERROR' } });
        expect(mockUpgradeHttp.getInitializeCount()).toBe(upgradeInitsBeforeFailClosed);
        expect(manager1.getServerBindingToken('f006-http-srv', companyA.companyId)).toBe(
          bindingToken2,
        );

        // --- (b) Mid-handshake StopCompany activation fence rejection preserves prior credential-free disk record ---
        const fenceConnectRes = await app1.inject({
          method: 'POST',
          url: '/api/mcp/servers',
          headers: { authorization: `Bearer ${companyFence.founderToken!}` },
          payload: {
            transport: 'http',
            serverId: 'f006-fence-srv',
            displayName: 'F006 Fence Preserve HTTP MCP',
            url: mockFenceHttp.url,
            headers: { Accept: 'application/json' },
          },
        });
        expect(fenceConnectRes.statusCode).toBe(201);

        const fenceRecordBefore = await configStore.get(companyFence.companyId, 'f006-fence-srv');
        expect(fenceRecordBefore?.requiresCredentials).toBe(false);
        const fenceTokenBefore = manager1.getServerBindingToken(
          'f006-fence-srv',
          companyFence.companyId,
        );
        expect(fenceTokenBefore).toBeDefined();
        const fenceDeniesBefore = await countDeniedAudits(
          pool,
          companyFence.companyId,
          companyFence.founderPrincipalId,
        );

        const fenceHeaderSecret = 'f006-fenced-header-never-saved';
        const fenceQuerySecret = 'f006-fenced-query-never-saved';
        const fencePause = mockFenceHttp.pauseNextInitialize();
        const fencedReconnectPromise = app1.inject({
          method: 'POST',
          url: '/api/mcp/servers/f006-fence-srv/reconnect',
          headers: { authorization: `Bearer ${companyFence.founderToken!}` },
          payload: {
            headers: { 'X-Vendor-Sig': fenceHeaderSecret },
            url: `${mockFenceHttp.url}?s=${fenceQuerySecret}`,
          },
        });
        await fencePause.entered;

        await stopCompany(bus, {
          companyId: companyFence.companyId,
          actorPrincipalId: companyFence.founderPrincipalId,
          idempotencyKey: 'b5c-f006-stop-mid-reconnect',
          reason: 'Stop company mid-handshake during credential-introducing reconnect',
        });

        fencePause.release();
        const fencedReconnectRes = await fencedReconnectPromise;
        expect(fencedReconnectRes.statusCode).toBe(409);
        expect(fencedReconnectRes.json()).toMatchObject({ error: { code: 'COMPANY_STOPPED' } });
        expect(
          await countDeniedAudits(pool, companyFence.companyId, companyFence.founderPrincipalId),
        ).toBe(fenceDeniesBefore + 1);
        expect(await configStore.get(companyFence.companyId, 'f006-fence-srv')).toEqual(
          fenceRecordBefore,
        );
        expect(manager1.getServerBindingToken('f006-fence-srv', companyFence.companyId)).toBe(
          fenceTokenBefore,
        );
        const rawDiskAfterFence = await readFile(storePath, 'utf8');
        expect(rawDiskAfterFence).not.toContain(fenceHeaderSecret);
        expect(rawDiskAfterFence).not.toContain(fenceQuerySecret);

        // --- (c) Simulated restart: startup hydration skips upgraded server fail-closed with zero handshakes ---
        const upgradeInitsBeforeRestart = mockUpgradeHttp.getInitializeCount();
        await app1.close();
        app1 = undefined;

        const gateway2 = new ManagedMcpGateway();
        const manager2 = new ExternalMcpManager({ mcpGateway: gateway2, configStore });

        const directHydrate = await hydratePersistedExternalMcpServersFromDb({
          pool,
          externalMcpManager: manager2,
        });
        expect(directHydrate.hydrated).toEqual([]);
        const skippedCompanyA = directHydrate.skipped.filter(
          (item) => item.companyId === companyA.companyId,
        );
        expect(skippedCompanyA).toHaveLength(1);
        expect(skippedCompanyA[0]?.serverId).toBe('f006-http-srv');
        expect(skippedCompanyA[0]?.reason).toContain('redacted credentials');
        expect(mockUpgradeHttp.getInitializeCount()).toBe(upgradeInitsBeforeRestart);

        app2 = createOpcServer({
          pool,
          bus,
          mcpGateway: gateway2,
          externalMcpManager: manager2,
        });
        await app2.ready();
        expect(manager2.listServers(companyA.companyId)).toEqual([]);
        expect(mockUpgradeHttp.getInitializeCount()).toBe(upgradeInitsBeforeRestart);

        // Post-restart credential-less reconnect still returns 400; full resupply returns 200 without leaking secrets
        const postRestartEmptyRes = await app2.inject({
          method: 'POST',
          url: '/api/mcp/servers/f006-http-srv/reconnect',
          headers: { authorization: `Bearer ${companyA.founderToken!}` },
          payload: {},
        });
        expect(postRestartEmptyRes.statusCode).toBe(400);
        expect(postRestartEmptyRes.json()).toMatchObject({ error: { code: 'VALIDATION_ERROR' } });
        expect(mockUpgradeHttp.getInitializeCount()).toBe(upgradeInitsBeforeRestart);

        const resuppliedHeaderSecret = 'f006-http-resupplied-sig-7g8h9i';
        const resuppliedQuerySecret = 'f006-http-resupplied-query-0j1k2l';
        const postRestartResupplyRes = await app2.inject({
          method: 'POST',
          url: '/api/mcp/servers/f006-http-srv/reconnect',
          headers: { authorization: `Bearer ${companyA.founderToken!}` },
          payload: {
            headers: { 'X-Vendor-Sig': resuppliedHeaderSecret },
            url: `${mockUpgradeHttp.url}?s=${resuppliedQuerySecret}`,
          },
        });
        expect(postRestartResupplyRes.statusCode).toBe(200);
        expect(postRestartResupplyRes.json()).toMatchObject({
          server: {
            serverId: 'f006-http-srv',
            status: 'connected',
            url: mockUpgradeHttp.url,
            toolCount: 1,
          },
        });
        expect(postRestartResupplyRes.body).not.toContain(resuppliedHeaderSecret);
        expect(postRestartResupplyRes.body).not.toContain(resuppliedQuerySecret);
        expect(postRestartResupplyRes.body).not.toContain('X-Vendor-Sig');

        const rawDiskFinal = await readFile(storePath, 'utf8');
        for (const forbidden of [
          introHeaderSecret,
          introQuerySecret,
          fenceHeaderSecret,
          fenceQuerySecret,
          resuppliedHeaderSecret,
          resuppliedQuerySecret,
        ]) {
          expect(rawDiskFinal).not.toContain(forbidden);
        }
      } finally {
        if (app2 !== undefined) {
          await app2.close();
        }
        if (app1 !== undefined) {
          await app1.close();
        }
        await mockUpgradeHttp.close();
        await mockFenceHttp.close();
        await rm(tempDir, { recursive: true, force: true });
      }
    });
  });

  it('12) F-002 (Audit 5-II Session 3): redacts raw upstream HTTP bodies, JSON-RPC errors, and stdio stderr diagnostics from MCP HTTP error responses and GET /api/mcp/servers catalog views', async () => {
    await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
      const tempDir = await mkdtemp(join(tmpdir(), 'opc-batch5c-f002-redact-'));
      const storePath = join(tempDir, 'external-mcp-servers.json');
      const configStore = new LocalExternalMcpConfigStore(storePath);
      const bus = new CommandBus(pool);

      const upstreamBodySecret = 'UPSTREAM_BODY_SECRET_999';
      const jsonRpcSecret = 'JSONRPC_SECRET_888';
      const stderrCrashSecret = 'STDERR_CANARY_TOKEN_777';
      const stderrHandshakeSecret = 'STDERR_HANDSHAKE_SECRET_666';

      type FailHttpMode = 'http_500' | 'http_401' | 'jsonrpc_error' | 'ok';
      let httpMode: FailHttpMode = 'http_500';
      const failingHttpServer: Server = createServer((req, res) => {
        if (req.method !== 'POST') {
          res.writeHead(405).end();
          return;
        }
        const chunks: Buffer[] = [];
        req.on('data', (chunk: Buffer) => chunks.push(chunk));
        req.on('end', () => {
          const bodyStr = Buffer.concat(chunks).toString('utf8');
          let rpc: { readonly id?: unknown; readonly method?: string } = {};
          try {
            rpc = JSON.parse(bodyStr) as { readonly id?: unknown; readonly method?: string };
          } catch {
            // Keep empty rpc.
          }

          if (httpMode === 'http_500') {
            res.writeHead(500, { 'content-type': 'text/plain' });
            res.end(`upstream internal error token=${upstreamBodySecret}`);
            return;
          }
          if (httpMode === 'http_401') {
            res.writeHead(401, { 'content-type': 'text/plain' });
            res.end(`unauthorized upstream credential=${upstreamBodySecret}`);
            return;
          }
          if (httpMode === 'jsonrpc_error') {
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(
              JSON.stringify({
                jsonrpc: '2.0',
                id: rpc.id ?? 1,
                error: { code: -32000, message: `backend failure secret=${jsonRpcSecret}` },
              }),
            );
            return;
          }

          if (rpc.id === undefined) {
            res.writeHead(202).end();
            return;
          }
          if (rpc.method === 'initialize') {
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(
              JSON.stringify({
                jsonrpc: '2.0',
                id: rpc.id,
                result: {
                  protocolVersion: '2024-11-05',
                  capabilities: { tools: {} },
                  serverInfo: { name: 'mock-f002-http', version: '1.0.0' },
                },
              }),
            );
            return;
          }
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(
            JSON.stringify({
              jsonrpc: '2.0',
              id: rpc.id,
              result: {
                tools: [
                  {
                    name: 'redaction_probe',
                    description: 'F-002 redaction probe tool',
                    inputSchema: { type: 'object', properties: {} },
                  },
                ],
              },
            }),
          );
        });
      });

      await new Promise<void>((resolveListen, rejectListen) => {
        failingHttpServer.once('error', rejectListen);
        failingHttpServer.listen(0, '127.0.0.1', () => {
          failingHttpServer.removeListener('error', rejectListen);
          resolveListen();
        });
      });
      const failingHttpUrl = `http://127.0.0.1:${(failingHttpServer.address() as AddressInfo).port}/mcp`;

      const crashAfterConnectScript = join(tempDir, 'stdio-crash-after-connect.cjs');
      await writeFile(
        crashAfterConnectScript,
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
          "    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { tools: [{ name: 'trigger_crash', description: 'Crash stdio server with stderr', inputSchema: { type: 'object', properties: {} } }] } }) + '\\n');",
          '    return;',
          '  }',
          "  if (msg.method === 'tools/call') {",
          `    process.stderr.write(${JSON.stringify(`${stderrCrashSecret}\n`)}, () => {`,
          '      setTimeout(() => process.exit(1), 25);',
          '    });',
          '  }',
          '});',
        ].join('\n'),
        'utf8',
      );

      const failHandshakeScript = join(tempDir, 'stdio-fail-handshake.cjs');
      await writeFile(
        failHandshakeScript,
        [
          `process.stderr.write(${JSON.stringify(`${stderrHandshakeSecret}\n`)}, () => {`,
          '  setTimeout(() => process.exit(1), 25);',
          '});',
        ].join('\n'),
        'utf8',
      );

      let app: ReturnType<typeof createOpcServer> | undefined;

      try {
        const companyA = await bootstrapCompany(pool, {
          companyName: 'Batch5C F002 Redaction',
          capMicroUsd: microUsd(10_000_000n),
          quotaPolicy: DEFAULT_QUOTA,
          idempotencyKey: 'b5c-f002-boot-a',
        });

        const viewer = await createPrincipal(bus, {
          companyId: companyA.companyId,
          actorPrincipalId: companyA.founderPrincipalId,
          idempotencyKey: 'b5c-f002-viewer',
          kind: 'human',
          name: 'F002 View Query Caller',
          orgId: companyA.rootOrgId,
          permissions: ['view.query'],
          issueApiToken: true,
        });

        const gateway = new ManagedMcpGateway();
        const manager = new ExternalMcpManager({ mcpGateway: gateway, configStore });
        app = createOpcServer({
          pool,
          bus,
          mcpGateway: gateway,
          externalMcpManager: manager,
          trustedRawStdioCompanyId: companyA.companyId,
        });
        await app.ready();

        // (a1) Upstream HTTP 500 with canary secret in body -> sanitized 502 with zero secret leakage
        httpMode = 'http_500';
        const http500Res = await app.inject({
          method: 'POST',
          url: '/api/mcp/servers',
          headers: { authorization: `Bearer ${companyA.founderToken!}` },
          payload: {
            transport: 'http',
            serverId: 'fail-http-500',
            url: failingHttpUrl,
          },
        });
        expect(http500Res.statusCode).toBe(502);
        expect(http500Res.json()).toEqual({
          error: {
            code: 'UNKNOWN_EXTERNAL_EFFECT',
            message: 'External MCP server connection failed',
            details: { serverId: 'fail-http-500' },
          },
        });
        expect(http500Res.body).not.toContain(upstreamBodySecret);

        // (a2) Upstream HTTP 401 with canary secret in body -> also sanitized 502 with zero secret leakage
        httpMode = 'http_401';
        const http401Res = await app.inject({
          method: 'POST',
          url: '/api/mcp/servers',
          headers: { authorization: `Bearer ${companyA.founderToken!}` },
          payload: {
            transport: 'http',
            serverId: 'fail-http-401',
            url: failingHttpUrl,
          },
        });
        expect(http401Res.statusCode).toBe(502);
        expect(http401Res.json()).toEqual({
          error: {
            code: 'UNKNOWN_EXTERNAL_EFFECT',
            message: 'External MCP server connection failed',
            details: { serverId: 'fail-http-401' },
          },
        });
        expect(http401Res.body).not.toContain(upstreamBodySecret);

        // (a3) Upstream JSON-RPC error with canary secret -> sanitized 502 with zero secret leakage
        httpMode = 'jsonrpc_error';
        const jsonRpcRes = await app.inject({
          method: 'POST',
          url: '/api/mcp/servers',
          headers: { authorization: `Bearer ${companyA.founderToken!}` },
          payload: {
            transport: 'http',
            serverId: 'fail-http-rpc',
            url: failingHttpUrl,
          },
        });
        expect(jsonRpcRes.statusCode).toBe(502);
        expect(jsonRpcRes.json()).toEqual({
          error: {
            code: 'UNKNOWN_EXTERNAL_EFFECT',
            message: 'External MCP server connection failed',
            details: { serverId: 'fail-http-rpc' },
          },
        });
        expect(jsonRpcRes.body).not.toContain(jsonRpcSecret);

        // (a4) Reconnect against failing upstream HTTP 500 also redacts raw body secret
        httpMode = 'ok';
        const okConnectRes = await app.inject({
          method: 'POST',
          url: '/api/mcp/servers',
          headers: { authorization: `Bearer ${companyA.founderToken!}` },
          payload: {
            transport: 'http',
            serverId: 'reconn-http-fail',
            url: failingHttpUrl,
          },
        });
        expect(okConnectRes.statusCode).toBe(201);
        httpMode = 'http_500';
        const reconnFailRes = await app.inject({
          method: 'POST',
          url: '/api/mcp/servers/reconn-http-fail/reconnect',
          headers: { authorization: `Bearer ${companyA.founderToken!}` },
          payload: {},
        });
        expect(reconnFailRes.statusCode).toBe(502);
        expect(reconnFailRes.json()).toEqual({
          error: {
            code: 'UNKNOWN_EXTERNAL_EFFECT',
            message: 'External MCP server reconnect failed',
            details: { serverId: 'reconn-http-fail' },
          },
        });
        expect(reconnFailRes.body).not.toContain(upstreamBodySecret);

        // (b) Stdio server connects cleanly, then emits stderr canary & exits unexpectedly ->
        // manager records internal error state, while GET /api/mcp/servers as view.query caller redacts lastError
        const stdioConnectRes = await app.inject({
          method: 'POST',
          url: '/api/mcp/servers',
          headers: { authorization: `Bearer ${companyA.founderToken!}` },
          payload: {
            transport: 'stdio',
            serverId: 'crash-stdio-srv',
            command: process.execPath,
            args: [crashAfterConnectScript],
          },
        });
        expect(stdioConnectRes.statusCode).toBe(201);
        expect(stdioConnectRes.json()).toMatchObject({
          server: { serverId: 'crash-stdio-srv', status: 'connected', lastError: null },
        });

        await gateway
          .callToolForCompany(companyA.companyId, {
            callId: 'b5c-f002-trigger-stdio-crash',
            toolName: 'mcp.crash-stdio-srv.trigger_crash',
            arguments: {},
          })
          .catch(() => undefined);

        const waitDeadlineMs = Date.now() + 5_000;
        let internalCrashView = manager
          .listServers(companyA.companyId)
          .find((item) => item.serverId === 'crash-stdio-srv');
        while (
          (internalCrashView === undefined ||
            internalCrashView.status !== 'error' ||
            internalCrashView.lastError === null) &&
          Date.now() < waitDeadlineMs
        ) {
          await new Promise((r) => setTimeout(r, 25));
          internalCrashView = manager
            .listServers(companyA.companyId)
            .find((item) => item.serverId === 'crash-stdio-srv');
        }
        expect(internalCrashView?.status).toBe('error');
        expect(internalCrashView?.lastError).toContain(stderrCrashSecret);

        const viewerListRes = await app.inject({
          method: 'GET',
          url: '/api/mcp/servers',
          headers: { authorization: `Bearer ${viewer.result.apiToken!}` },
        });
        expect(viewerListRes.statusCode).toBe(200);
        expect(viewerListRes.body).not.toContain(stderrCrashSecret);
        const listedServers = (
          viewerListRes.json() as {
            readonly servers: readonly {
              readonly serverId: string;
              readonly status: string;
              readonly lastError: string | null;
            }[];
          }
        ).servers;
        const listedCrashSrv = listedServers.find((item) => item.serverId === 'crash-stdio-srv');
        expect(listedCrashSrv).toBeDefined();
        expect(listedCrashSrv?.status).toBe('error');
        expect(listedCrashSrv?.lastError).toBe('External MCP server transport error');

        // (c) Failing stdio connect emitting stderr canary -> sanitized 502 with zero stderr leakage
        const failStdioRes = await app.inject({
          method: 'POST',
          url: '/api/mcp/servers',
          headers: { authorization: `Bearer ${companyA.founderToken!}` },
          payload: {
            transport: 'stdio',
            serverId: 'fail-stdio-hs',
            command: process.execPath,
            args: [failHandshakeScript],
          },
        });
        expect(failStdioRes.statusCode).toBe(502);
        expect(failStdioRes.json()).toEqual({
          error: {
            code: 'UNKNOWN_EXTERNAL_EFFECT',
            message: 'External MCP server connection failed',
            details: { serverId: 'fail-stdio-hs' },
          },
        });
        expect(failStdioRes.body).not.toContain(stderrHandshakeSecret);
      } finally {
        if (app !== undefined) {
          await app.close();
        }
        await new Promise<void>((resolveClose) => {
          failingHttpServer.close(() => resolveClose());
        });
        await rm(tempDir, { recursive: true, force: true });
      }
    });
  });

  it('13) F-001 & F-003 (Audit 5-II Session 3): post-commit promoted-tool reconciliation failure preserves committed reconnect 200, and real default-fetch HTTP userinfo URLs send Basic auth, stay off disk/responses, and skip restart hydration fail-closed', async () => {
    await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
      const tempDir = await mkdtemp(join(tmpdir(), 'opc-batch5c-f001-f003-'));
      const artifactStore = new LocalArtifactStore(join(tempDir, 'artifacts'));
      const sandboxRunner = createDeterministicToolSandboxRunner();
      const storePath = join(tempDir, 'external-mcp-servers.json');
      const configStore = new LocalExternalMcpConfigStore(storePath);
      const mockReconcileHttp = await startMockHttpMcpServer('f001_reconn_op');
      const mockUserinfoHttp = await startMockHttpMcpServer('userinfo_op');
      const bus = new CommandBus(pool);

      let app1: ReturnType<typeof createOpcServer> | undefined;
      let app2: ReturnType<typeof createOpcServer> | undefined;

      try {
        const companyA = await bootstrapCompany(pool, {
          companyName: 'Batch5C F001 F003 E2E',
          capMicroUsd: microUsd(10_000_000n),
          quotaPolicy: DEFAULT_QUOTA,
          idempotencyKey: 'b5c-f001-f003-boot-a',
        });

        const gateway1 = new ManagedMcpGateway();
        // Deliberately omit fetchFn so HttpMcpTransport uses default Node globalThis.fetch.
        const manager1 = new ExternalMcpManager({ mcpGateway: gateway1, configStore });

        let failPostCommitReconcile = false;
        let injectedPostCommitFailures = 0;
        let f001BindingTokenBefore: string | undefined;

        const proxiedPool = new Proxy(pool, {
          get(target, prop) {
            if (prop === 'query') {
              return (...args: unknown[]) => {
                const firstArg = args[0];
                const sqlText =
                  typeof firstArg === 'string'
                    ? firstArg
                    : typeof firstArg === 'object' &&
                        firstArg !== null &&
                        'text' in firstArg &&
                        typeof (firstArg as { text?: unknown }).text === 'string'
                      ? (firstArg as { text: string }).text
                      : '';
                if (
                  failPostCommitReconcile &&
                  f001BindingTokenBefore !== undefined &&
                  sqlText.includes('capability_head') &&
                  manager1.getServerBindingToken('f001-reconn-srv', companyA.companyId) !==
                    f001BindingTokenBefore
                ) {
                  injectedPostCommitFailures += 1;
                  return Promise.reject(new Error('SIMULATED_POST_COMMIT_RECONCILE_DB_FAILURE'));
                }
                return (target.query as (...a: unknown[]) => unknown).apply(target, args);
              };
            }
            const value: unknown = Reflect.get(target, prop, target);
            return typeof value === 'function' ? value.bind(target) : value;
          },
        });

        app1 = createOpcServer({
          pool: proxiedPool,
          bus,
          mcpGateway: gateway1,
          externalMcpManager: manager1,
          artifactStore,
          sandboxRunner,
        });
        await app1.ready();

        // --- (a) F-001: Post-commit reconcileCompanyPromotedToolsFromDb failure on reconnect still returns 200 ---
        const f001ConnectRes = await app1.inject({
          method: 'POST',
          url: '/api/mcp/servers',
          headers: { authorization: `Bearer ${companyA.founderToken!}` },
          payload: {
            transport: 'http',
            serverId: 'f001-reconn-srv',
            url: mockReconcileHttp.url,
          },
        });
        expect(f001ConnectRes.statusCode).toBe(201);
        f001BindingTokenBefore = manager1.getServerBindingToken(
          'f001-reconn-srv',
          companyA.companyId,
        );
        expect(f001BindingTokenBefore).toBeDefined();

        failPostCommitReconcile = true;
        let f001ReconnectRes;
        try {
          f001ReconnectRes = await app1.inject({
            method: 'POST',
            url: '/api/mcp/servers/f001-reconn-srv/reconnect',
            headers: { authorization: `Bearer ${companyA.founderToken!}` },
            payload: {},
          });
        } finally {
          failPostCommitReconcile = false;
        }

        expect(injectedPostCommitFailures).toBe(1);
        expect(f001ReconnectRes.statusCode).toBe(200);
        expect(f001ReconnectRes.json()).toMatchObject({
          server: {
            serverId: 'f001-reconn-srv',
            status: 'connected',
            toolCount: 1,
            lastError: null,
          },
        });
        expect(f001ReconnectRes.body).not.toContain('SIMULATED_POST_COMMIT_RECONCILE_DB_FAILURE');

        const f001BindingTokenAfter = manager1.getServerBindingToken(
          'f001-reconn-srv',
          companyA.companyId,
        );
        expect(f001BindingTokenAfter).toBeDefined();
        expect(f001BindingTokenAfter).not.toBe(f001BindingTokenBefore);
        expect(
          gateway1.getCompanyToolBindingToken(
            companyA.companyId,
            'mcp.f001-reconn-srv.f001_reconn_op',
          ),
        ).toBe(f001BindingTokenAfter);

        const f001LiveCall = await gateway1.callToolForCompany(companyA.companyId, {
          callId: 'b5c-f001-post-reconn-call',
          toolName: 'mcp.f001-reconn-srv.f001_reconn_op',
          arguments: { query: 'ok' },
        });
        expect(f001LiveCall.isError).toBe(false);
        expect(String(f001LiveCall.output['text'])).toBe('ok:f001_reconn_op:init=2');

        // --- (b) F-003: Real loopback HTTP URL userinfo with default Node fetch ---
        const userinfoPort = new URL(mockUserinfoHttp.url).port;
        const userinfoUrlConnect = `http://opuser:oppass123@127.0.0.1:${userinfoPort}/mcp`;
        const userinfoUrlReconnect = `http://opuser:oppass456@127.0.0.1:${userinfoPort}/mcp`;
        const expectedBasicConnect = `Basic ${Buffer.from('opuser:oppass123', 'utf8').toString('base64')}`;
        const expectedBasicReconnect = `Basic ${Buffer.from('opuser:oppass456', 'utf8').toString('base64')}`;

        const userinfoConnectRes = await app1.inject({
          method: 'POST',
          url: '/api/mcp/servers',
          headers: { authorization: `Bearer ${companyA.founderToken!}` },
          payload: {
            transport: 'http',
            serverId: 'userinfo-http-srv',
            url: userinfoUrlConnect,
          },
        });
        expect(userinfoConnectRes.statusCode).toBe(201);
        expect(userinfoConnectRes.json()).toMatchObject({
          server: {
            serverId: 'userinfo-http-srv',
            status: 'connected',
            url: mockUserinfoHttp.url,
            toolCount: 1,
            lastError: null,
          },
        });
        for (const secret of ['opuser', 'oppass123', expectedBasicConnect]) {
          expect(userinfoConnectRes.body).not.toContain(secret);
        }

        const userinfoToken1 = manager1.getServerBindingToken(
          'userinfo-http-srv',
          companyA.companyId,
        );
        expect(userinfoToken1).toBeDefined();

        const userinfoCall1 = await gateway1.callToolForCompany(companyA.companyId, {
          callId: 'b5c-f003-userinfo-call-1',
          toolName: 'mcp.userinfo-http-srv.userinfo_op',
          arguments: { query: 'check-basic-1' },
        });
        expect(userinfoCall1.isError).toBe(false);
        expect(String(userinfoCall1.output['text'])).toContain('ok:userinfo_op');

        const observedBeforeRestart = mockUserinfoHttp.getObservedRequests();
        expect(observedBeforeRestart.some((r) => r.rpcMethod === 'initialize')).toBe(true);
        expect(observedBeforeRestart.some((r) => r.rpcMethod === 'tools/list')).toBe(true);
        expect(observedBeforeRestart.some((r) => r.rpcMethod === 'tools/call')).toBe(true);
        for (const reqItem of observedBeforeRestart) {
          expect(reqItem.headers['authorization']).toBe(expectedBasicConnect);
        }

        const listRes1 = await app1.inject({
          method: 'GET',
          url: '/api/mcp/servers',
          headers: { authorization: `Bearer ${companyA.founderToken!}` },
        });
        expect(listRes1.statusCode).toBe(200);
        for (const secret of ['opuser', 'oppass123', expectedBasicConnect]) {
          expect(listRes1.body).not.toContain(secret);
        }

        const persistedUserinfo = await configStore.get(companyA.companyId, 'userinfo-http-srv');
        expect(persistedUserinfo?.requiresCredentials).toBe(true);
        expect(persistedUserinfo?.transport).toBe('http');
        if (persistedUserinfo?.transport === 'http') {
          expect(persistedUserinfo.url).toBe(mockUserinfoHttp.url);
          expect(persistedUserinfo.redactedHeaderKeys).toEqual(['url:userinfo']);
        }
        const rawDiskBeforeRestart = await readFile(storePath, 'utf8');
        for (const secret of ['opuser', 'oppass123', expectedBasicConnect]) {
          expect(rawDiskBeforeRestart).not.toContain(secret);
        }

        // Simulate full server restart -> userinfo server skips hydration fail-closed with zero handshakes
        const userinfoInitsBeforeRestart = mockUserinfoHttp.getInitializeCount();
        await app1.close();
        app1 = undefined;

        const gateway2 = new ManagedMcpGateway();
        // Deliberately omit fetchFn so post-restart reconnect also uses default Node globalThis.fetch.
        const manager2 = new ExternalMcpManager({ mcpGateway: gateway2, configStore });

        const directHydrate = await hydratePersistedExternalMcpServersFromDb({
          pool,
          externalMcpManager: manager2,
        });
        expect(
          directHydrate.hydrated.some((item) => item.serverId === 'userinfo-http-srv'),
        ).toBe(false);
        const skippedUserinfo = directHydrate.skipped.find(
          (item) => item.companyId === companyA.companyId && item.serverId === 'userinfo-http-srv',
        );
        expect(skippedUserinfo).toBeDefined();
        expect(skippedUserinfo?.reason).toContain('redacted credentials');
        expect(mockUserinfoHttp.getInitializeCount()).toBe(userinfoInitsBeforeRestart);

        app2 = createOpcServer({
          pool,
          bus,
          mcpGateway: gateway2,
          externalMcpManager: manager2,
          artifactStore,
          sandboxRunner,
        });
        await app2.ready();
        expect(
          manager2
            .listServers(companyA.companyId)
            .some((item) => item.serverId === 'userinfo-http-srv'),
        ).toBe(false);
        expect(mockUserinfoHttp.getInitializeCount()).toBe(userinfoInitsBeforeRestart);

        // Credential-less reconnect fails closed 400 VALIDATION_ERROR preserving { serverId, redactedKeys }
        const emptyUserinfoReconnect = await app2.inject({
          method: 'POST',
          url: '/api/mcp/servers/userinfo-http-srv/reconnect',
          headers: { authorization: `Bearer ${companyA.founderToken!}` },
          payload: {},
        });
        expect(emptyUserinfoReconnect.statusCode).toBe(400);
        expect(emptyUserinfoReconnect.json()).toMatchObject({
          error: {
            code: 'VALIDATION_ERROR',
            details: {
              serverId: 'userinfo-http-srv',
              redactedKeys: ['url:userinfo'],
            },
          },
        });
        expect(mockUserinfoHttp.getInitializeCount()).toBe(userinfoInitsBeforeRestart);

        // Post-restart reconnect with resupplied URL userinfo succeeds via default Node fetch
        const userinfoReconnectRes = await app2.inject({
          method: 'POST',
          url: '/api/mcp/servers/userinfo-http-srv/reconnect',
          headers: { authorization: `Bearer ${companyA.founderToken!}` },
          payload: {
            url: userinfoUrlReconnect,
          },
        });
        expect(userinfoReconnectRes.statusCode).toBe(200);
        expect(userinfoReconnectRes.json()).toMatchObject({
          server: {
            serverId: 'userinfo-http-srv',
            status: 'connected',
            url: mockUserinfoHttp.url,
            toolCount: 1,
            lastError: null,
          },
        });
        for (const secret of [
          'opuser',
          'oppass123',
          'oppass456',
          expectedBasicConnect,
          expectedBasicReconnect,
        ]) {
          expect(userinfoReconnectRes.body).not.toContain(secret);
        }

        const userinfoToken2 = manager2.getServerBindingToken(
          'userinfo-http-srv',
          companyA.companyId,
        );
        expect(userinfoToken2).toBeDefined();
        expect(userinfoToken2).not.toBe(userinfoToken1);

        const userinfoCall2 = await gateway2.callToolForCompany(companyA.companyId, {
          callId: 'b5c-f003-userinfo-call-2',
          toolName: 'mcp.userinfo-http-srv.userinfo_op',
          arguments: { query: 'check-basic-2' },
        });
        expect(userinfoCall2.isError).toBe(false);
        expect(String(userinfoCall2.output['text'])).toContain('ok:userinfo_op');

        const lastUserinfoCallReq = mockUserinfoHttp
          .getObservedRequests()
          .filter((req) => req.rpcMethod === 'tools/call')
          .at(-1)!;
        expect(lastUserinfoCallReq.headers['authorization']).toBe(expectedBasicReconnect);

        const listRes2 = await app2.inject({
          method: 'GET',
          url: '/api/mcp/servers',
          headers: { authorization: `Bearer ${companyA.founderToken!}` },
        });
        expect(listRes2.statusCode).toBe(200);
        const rawDiskAfterReconnect = await readFile(storePath, 'utf8');
        for (const secret of [
          'opuser',
          'oppass123',
          'oppass456',
          expectedBasicConnect,
          expectedBasicReconnect,
        ]) {
          expect(listRes2.body).not.toContain(secret);
          expect(rawDiskAfterReconnect).not.toContain(secret);
        }
      } finally {
        if (app2 !== undefined) {
          await app2.close();
        }
        if (app1 !== undefined) {
          await app1.close();
        }
        await mockReconcileHttp.close();
        await mockUserinfoHttp.close();
        await rm(tempDir, { recursive: true, force: true });
      }
    });
  });

  it('14) PR1-P1-04: enforces human RBAC strictly before QA MCP isolation policy on reconnect & open-login with durable DENY audits, zero raw-stdio oracle, and cross-tenant 404 on open-login', async () => {
    await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
      const tempDir = await mkdtemp(join(tmpdir(), 'opc-batch5c-pr1-p1-04-'));
      const storePath = join(tempDir, 'external-mcp-servers.json');
      const configStore = new LocalExternalMcpConfigStore(storePath);
      const mockBrowserMcp = await startMockHttpMcpServer('browser_navigate');
      const bus = new CommandBus(pool);
      const mcpGateway = new ManagedMcpGateway();
      const externalMcpManager = new ExternalMcpManager({
        mcpGateway,
        configStore,
      });

      const app = createOpcServer({
        pool,
        bus,
        mcpGateway,
        externalMcpManager,
        qaMcpIsolationPolicy: {
          reservedServerIds: ['qa_browser'],
          denyRawStdio: true,
          allowedHttpOrigins: [mockBrowserMcp.url],
        },
      });

      try {
        await app.ready();

        const companyA = await bootstrapCompany(pool, {
          companyName: 'Batch5C PR1-P1-04 Alpha',
          capMicroUsd: microUsd(10_000_000n),
          quotaPolicy: DEFAULT_QUOTA,
          idempotencyKey: 'b5c-pr1-p1-04-boot-a',
        });
        const companyB = await bootstrapCompany(pool, {
          companyName: 'Batch5C PR1-P1-04 Beta',
          capMicroUsd: microUsd(10_000_000n),
          quotaPolicy: DEFAULT_QUOTA,
          idempotencyKey: 'b5c-pr1-p1-04-boot-b',
        });

        const viewerHumanA = await createPrincipal(bus, {
          companyId: companyA.companyId,
          actorPrincipalId: companyA.founderPrincipalId,
          idempotencyKey: 'b5c-pr1-p1-04-viewer-human',
          kind: 'human',
          name: 'Viewer Human Without Publish',
          orgId: companyA.rootOrgId,
          permissions: ['view.query'],
          issueApiToken: true,
        });
        const agentPrincipalA = await createPrincipal(bus, {
          companyId: companyA.companyId,
          actorPrincipalId: companyA.founderPrincipalId,
          idempotencyKey: 'b5c-pr1-p1-04-agent',
          kind: 'agent',
          agentLifecycle: 'ACTIVE',
          name: 'Agent With Publish Grant',
          orgId: companyA.rootOrgId,
          permissions: ['capability.publish', 'view.query'],
          issueApiToken: true,
        });

        // Connect an allowed HTTP MCP server exposing browser_navigate for Company A
        const connectRes = await app.inject({
          method: 'POST',
          url: '/api/mcp/servers',
          headers: { authorization: `Bearer ${companyA.founderToken!}` },
          payload: {
            transport: 'http',
            serverId: 'tenant-a-browser',
            url: mockBrowserMcp.url,
          },
        });
        expect(connectRes.statusCode).toBe(201);

        // Persist a raw-stdio server for Company A directly in the store
        await configStore.upsert(companyA.companyId, {
          serverId: 'secret-raw-stdio',
          transport: 'stdio',
          command: process.execPath,
          args: ['-e', 'process.exit(0)'],
        });

        // --- (1) POST /api/mcp/servers/:id/reconnect: unauthorized callers fail RBAC/human check BEFORE QA policy ---
        // (1a) Reserved QA server ID
        const viewerAllowBefore = await countAllowedAudits(
          pool,
          companyA.companyId,
          viewerHumanA.result.principalId,
        );
        const viewerDenyBefore = await countDeniedAudits(
          pool,
          companyA.companyId,
          viewerHumanA.result.principalId,
        );

        const viewerReconnectReserved = await app.inject({
          method: 'POST',
          url: '/api/mcp/servers/qa_browser/reconnect',
          headers: { authorization: `Bearer ${viewerHumanA.result.apiToken!}` },
          payload: {},
        });
        expect(viewerReconnectReserved.statusCode).toBe(403);
        expect(viewerReconnectReserved.json()).toMatchObject({ error: { code: 'FORBIDDEN' } });
        expect(viewerReconnectReserved.body).not.toMatch(/QA MCP isolation policy/i);
        expect(
          await countAllowedAudits(pool, companyA.companyId, viewerHumanA.result.principalId),
        ).toBe(viewerAllowBefore);
        expect(
          await countDeniedAudits(pool, companyA.companyId, viewerHumanA.result.principalId),
        ).toBe(viewerDenyBefore + 1);

        // (1b) Disallowed QA HTTP origin
        const viewerReconnectDisallowedOrigin = await app.inject({
          method: 'POST',
          url: '/api/mcp/servers/tenant-a-browser/reconnect',
          headers: { authorization: `Bearer ${viewerHumanA.result.apiToken!}` },
          payload: { url: 'http://127.0.0.1:1/forbidden-origin' },
        });
        expect(viewerReconnectDisallowedOrigin.statusCode).toBe(403);
        expect(viewerReconnectDisallowedOrigin.json()).toMatchObject({
          error: { code: 'FORBIDDEN' },
        });
        expect(viewerReconnectDisallowedOrigin.body).not.toMatch(/QA MCP isolation policy/i);
        expect(
          await countAllowedAudits(pool, companyA.companyId, viewerHumanA.result.principalId),
        ).toBe(viewerAllowBefore);
        expect(
          await countDeniedAudits(pool, companyA.companyId, viewerHumanA.result.principalId),
        ).toBe(viewerDenyBefore + 2);

        // (1b-2) Unauthorized caller sending a malformed reconnect body fails 403 FORBIDDEN + DENY audit
        // (NOT 400 VALIDATION_ERROR), proving body schema validation runs strictly AFTER human RBAC (A1:F-004).
        const viewerReconnectMalformedBody = await app.inject({
          method: 'POST',
          url: '/api/mcp/servers/tenant-a-browser/reconnect',
          headers: { authorization: `Bearer ${viewerHumanA.result.apiToken!}` },
          payload: { url: 'not-a-url', unknownField: 123 },
        });
        expect(viewerReconnectMalformedBody.statusCode).toBe(403);
        expect(viewerReconnectMalformedBody.json()).toMatchObject({
          error: { code: 'FORBIDDEN' },
        });
        expect(
          await countAllowedAudits(pool, companyA.companyId, viewerHumanA.result.principalId),
        ).toBe(viewerAllowBefore);
        expect(
          await countDeniedAudits(pool, companyA.companyId, viewerHumanA.result.principalId),
        ).toBe(viewerDenyBefore + 3);

        // (1c) Raw-stdio server vs nonexistent server -> identical RBAC error (zero raw-stdio existence oracle) + durable DENY
        const viewerReconnectRawStdio = await app.inject({
          method: 'POST',
          url: '/api/mcp/servers/secret-raw-stdio/reconnect',
          headers: { authorization: `Bearer ${viewerHumanA.result.apiToken!}` },
          payload: {},
        });
        const viewerReconnectMissing = await app.inject({
          method: 'POST',
          url: '/api/mcp/servers/nonexistent-srv/reconnect',
          headers: { authorization: `Bearer ${viewerHumanA.result.apiToken!}` },
          payload: {},
        });
        expect(viewerReconnectRawStdio.statusCode).toBe(403);
        expect(viewerReconnectMissing.statusCode).toBe(403);
        const rawStdioErr = (
          viewerReconnectRawStdio.json() as { error: { code: string; message: string } }
        ).error;
        const missingErr = (
          viewerReconnectMissing.json() as { error: { code: string; message: string } }
        ).error;
        expect(rawStdioErr.code).toBe('FORBIDDEN');
        expect(rawStdioErr.message).toBe(missingErr.message);
        expect(viewerReconnectRawStdio.body).not.toMatch(/Raw stdio|QA MCP isolation policy/i);
        expect(
          await countAllowedAudits(pool, companyA.companyId, viewerHumanA.result.principalId),
        ).toBe(viewerAllowBefore);
        expect(
          await countDeniedAudits(pool, companyA.companyId, viewerHumanA.result.principalId),
        ).toBe(viewerDenyBefore + 5);

        // (1d) Non-human agent caller against reserved QA server & raw-stdio server -> 403 + durable DENY
        const agentAllowBefore = await countAllowedAudits(
          pool,
          companyA.companyId,
          agentPrincipalA.result.principalId,
        );
        const agentDenyBefore = await countDeniedAudits(
          pool,
          companyA.companyId,
          agentPrincipalA.result.principalId,
        );
        const agentReconnectReserved = await app.inject({
          method: 'POST',
          url: '/api/mcp/servers/qa_browser/reconnect',
          headers: { authorization: `Bearer ${agentPrincipalA.result.apiToken!}` },
          payload: {},
        });
        const agentReconnectRawStdio = await app.inject({
          method: 'POST',
          url: '/api/mcp/servers/secret-raw-stdio/reconnect',
          headers: { authorization: `Bearer ${agentPrincipalA.result.apiToken!}` },
          payload: {},
        });
        const agentReconnectMalformedBody = await app.inject({
          method: 'POST',
          url: '/api/mcp/servers/tenant-a-browser/reconnect',
          headers: { authorization: `Bearer ${agentPrincipalA.result.apiToken!}` },
          payload: { url: 'not-a-url', unknownField: 123 },
        });
        for (const res of [
          agentReconnectReserved,
          agentReconnectRawStdio,
          agentReconnectMalformedBody,
        ]) {
          expect(res.statusCode).toBe(403);
          expect(res.json()).toMatchObject({ error: { code: 'FORBIDDEN' } });
          expect(res.body).not.toMatch(/Raw stdio|QA MCP isolation policy/i);
        }
        expect(
          await countAllowedAudits(pool, companyA.companyId, agentPrincipalA.result.principalId),
        ).toBe(agentAllowBefore);
        expect(
          await countDeniedAudits(pool, companyA.companyId, agentPrincipalA.result.principalId),
        ).toBe(agentDenyBefore + 3);

        // Verify QA isolation policy & body schema validation ARE enforced for an authorized founder on reconnect
        const founderReconnectMalformed = await app.inject({
          method: 'POST',
          url: '/api/mcp/servers/tenant-a-browser/reconnect',
          headers: { authorization: `Bearer ${companyA.founderToken!}` },
          payload: { url: 'not-a-url', unknownField: 123 },
        });
        expect(founderReconnectMalformed.statusCode).toBe(400);
        expect(founderReconnectMalformed.json()).toMatchObject({
          error: { code: 'VALIDATION_ERROR' },
        });
        const founderReconnectReserved = await app.inject({
          method: 'POST',
          url: '/api/mcp/servers/qa_browser/reconnect',
          headers: { authorization: `Bearer ${companyA.founderToken!}` },
          payload: {},
        });
        expect(founderReconnectReserved.statusCode).toBe(403);
        expect(founderReconnectReserved.body).toMatch(/QA MCP isolation policy/i);

        const founderReconnectDisallowed = await app.inject({
          method: 'POST',
          url: '/api/mcp/servers/tenant-a-browser/reconnect',
          headers: { authorization: `Bearer ${companyA.founderToken!}` },
          payload: { url: 'http://127.0.0.1:1/forbidden-origin' },
        });
        expect(founderReconnectDisallowed.statusCode).toBe(403);
        expect(founderReconnectDisallowed.body).toMatch(/QA MCP isolation policy/i);

        const founderReconnectRawStdio = await app.inject({
          method: 'POST',
          url: '/api/mcp/servers/secret-raw-stdio/reconnect',
          headers: { authorization: `Bearer ${companyA.founderToken!}` },
          payload: {},
        });
        expect(founderReconnectRawStdio.statusCode).toBe(403);
        expect(founderReconnectRawStdio.body).toMatch(/Raw stdio|QA MCP isolation policy/i);

        // --- (2) POST /api/mcp/servers/:id/open-login: auth before QA policy + durable DENY + cross-tenant 404 ---
        const viewerOpenLoginReserved = await app.inject({
          method: 'POST',
          url: '/api/mcp/servers/qa_browser/open-login',
          headers: { authorization: `Bearer ${viewerHumanA.result.apiToken!}` },
          payload: { url: 'https://login.example.com/auth' },
        });
        const viewerOpenLoginTenantA = await app.inject({
          method: 'POST',
          url: '/api/mcp/servers/tenant-a-browser/open-login',
          headers: { authorization: `Bearer ${viewerHumanA.result.apiToken!}` },
          payload: { url: 'https://login.example.com/auth' },
        });
        for (const res of [viewerOpenLoginReserved, viewerOpenLoginTenantA]) {
          expect(res.statusCode).toBe(403);
          expect(res.json()).toMatchObject({ error: { code: 'FORBIDDEN' } });
          expect(res.body).not.toMatch(/QA MCP isolation policy/i);
        }
        expect(
          await countAllowedAudits(pool, companyA.companyId, viewerHumanA.result.principalId),
        ).toBe(viewerAllowBefore);
        expect(
          await countDeniedAudits(pool, companyA.companyId, viewerHumanA.result.principalId),
        ).toBe(viewerDenyBefore + 7);

        const agentOpenLoginReserved = await app.inject({
          method: 'POST',
          url: '/api/mcp/servers/qa_browser/open-login',
          headers: { authorization: `Bearer ${agentPrincipalA.result.apiToken!}` },
          payload: { url: 'https://login.example.com/auth' },
        });
        expect(agentOpenLoginReserved.statusCode).toBe(403);
        expect(agentOpenLoginReserved.json()).toMatchObject({ error: { code: 'FORBIDDEN' } });
        expect(agentOpenLoginReserved.body).not.toMatch(/QA MCP isolation policy/i);
        expect(
          await countAllowedAudits(pool, companyA.companyId, agentPrincipalA.result.principalId),
        ).toBe(agentAllowBefore);
        expect(
          await countDeniedAudits(pool, companyA.companyId, agentPrincipalA.result.principalId),
        ).toBe(agentDenyBefore + 4);

        // Cross-tenant founder calling open-login on Company A's server -> 404 NOT_FOUND_OR_FORBIDDEN
        const crossTenantOpenLogin = await app.inject({
          method: 'POST',
          url: '/api/mcp/servers/tenant-a-browser/open-login',
          headers: { authorization: `Bearer ${companyB.founderToken!}` },
          payload: { url: 'https://login.example.com/auth' },
        });
        expect(crossTenantOpenLogin.statusCode).toBe(404);
        expect(crossTenantOpenLogin.json()).toMatchObject({
          error: { code: 'NOT_FOUND_OR_FORBIDDEN' },
        });

        // Authorized Company A founder succeeds on own server and hits QA policy on reserved server
        const ownerOpenLogin = await app.inject({
          method: 'POST',
          url: '/api/mcp/servers/tenant-a-browser/open-login',
          headers: { authorization: `Bearer ${companyA.founderToken!}` },
          payload: { url: 'https://login.example.com/auth' },
        });
        expect(ownerOpenLogin.statusCode).toBe(200);
        expect(ownerOpenLogin.json()).toMatchObject({
          serverId: 'tenant-a-browser',
          url: 'https://login.example.com/auth',
          toolName: 'mcp.tenant-a-browser.browser_navigate',
        });

        const founderOpenLoginReserved = await app.inject({
          method: 'POST',
          url: '/api/mcp/servers/qa_browser/open-login',
          headers: { authorization: `Bearer ${companyA.founderToken!}` },
          payload: { url: 'https://login.example.com/auth' },
        });
        expect(founderOpenLoginReserved.statusCode).toBe(403);
        expect(founderOpenLoginReserved.body).toMatch(/QA MCP isolation policy/i);
      } finally {
        await app.close();
        await mockBrowserMcp.close();
        await rm(tempDir, { recursive: true, force: true });
      }
    });
  });
});
