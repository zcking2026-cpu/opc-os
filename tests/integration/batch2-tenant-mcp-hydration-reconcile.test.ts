import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { runCli } from '../../apps/cli/src/cli.js';
import { createOpcServer } from '../../apps/server/src/app.js';
import {
  connectStartupExternalMcpServersFromJson,
  createProductionServerDepsFromEnv,
} from '../../apps/server/src/index.js';
import {
  listRawGatewayTools,
  loadLiveCapabilityCatalogInTx,
} from '../../apps/server/src/founder-desk-routes.js';
import {
  addLineageEdge,
  hydratePromotedToolsFromDb,
  proposeChange,
  publishCapability,
  quarantineOrRevokeCapability,
  reconcileCapabilityHeadToGateway,
  recordCapabilityEvaluation,
  registerCapabilityVersion,
  runSandboxedRdTask,
  syncPublishedToolCapabilityToGateway,
} from '../../packages/evolution/src/index.js';
import {
  ExternalMcpManager,
  LocalArtifactStore,
  ManagedMcpGateway,
  SandboxedCodingRuntimeAdapter,
  type SandboxRunRequest,
  type SandboxRunnerPort,
} from '../../packages/gateway/src/index.js';
import {
  CommandBus,
  approveAction,
  bootstrapCompany,
  claimStep,
  commitAction,
  createPrincipal,
  createTask,
  getEnvelope,
  markAttemptHandoff,
  openEnvelope,
  prepareAction,
  recordAttemptOutcome,
  registerArtifact,
  reserveBudget,
  stopCompany,
  submitStepOutcome,
  transitionTask,
  verifyStep,
  withIsolatedTestDb,
  withTransaction,
} from '../../packages/kernel/src/index.js';
import {
  inspectRetirementReadiness,
  transitionAgentLifecycle,
} from '../../packages/org/src/index.js';
import {
  OpcError,
  microUsd,
  type CapabilityId,
  type CompanyId,
  type PrincipalId,
} from '../../packages/shared/src/index.js';

const REPO_MIGRATIONS_DIR = resolve(process.cwd(), 'migrations');

const DEFAULT_QUOTA = {
  maxAgents: 10,
  maxRequests: 10,
  maxQueued: 20,
  maxWaitMs: 5_000,
};

function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

async function expectOpcErrorCode(
  promise: Promise<unknown>,
  expectedCode: OpcError['code'],
): Promise<OpcError> {
  let caught: unknown;
  try {
    await promise;
  } catch (error) {
    caught = error;
  }
  expect(caught, `Expected OpcError(${expectedCode}), got ${String(caught)}`).toBeInstanceOf(
    OpcError,
  );
  const opcError = caught as OpcError;
  expect(opcError.code).toBe(expectedCode);
  return opcError;
}

/**
 * Deterministic in-process `SandboxRunnerPort` that verifies the exact promoted script bytes
 * read from `LocalArtifactStore` and echoes a parsed `# MARKER=<value>` tag + `input.json`.
 */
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

/**
 * Starts a lightweight in-process JSON-RPC HTTP MCP server exposing a single named tool.
 */
async function startMockHttpMcpServer(toolName: string): Promise<{
  readonly url: string;
  readonly close: () => Promise<void>;
}> {
  const server: Server = createServer((req, res) => {
    if (req.method !== 'POST') {
      res.writeHead(405).end();
      return;
    }
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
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

      if (rpc.id === undefined) {
        res.writeHead(202).end();
        return;
      }

      let result: unknown;
      if (rpc.method === 'initialize') {
        result = {
          protocolVersion: '2024-11-05',
          capabilities: { tools: {} },
          serverInfo: { name: 'mock-http-mcp', version: '1.0.0' },
        };
      } else if (rpc.method === 'tools/list') {
        result = {
          tools: [
            {
              name: toolName,
              description: `Mock HTTP MCP tool ${toolName}`,
              inputSchema: {
                type: 'object',
                properties: { query: { type: 'string' } },
              },
            },
          ],
        };
      } else if (rpc.method === 'tools/call') {
        result = {
          content: [{ type: 'text', text: `ok:${toolName}` }],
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
    close: async () =>
      await new Promise<void>((resolveClose) => {
        server.close(() => resolveClose());
      }),
  };
}

/**
 * Minimal inline stdio JSON-RPC MCP server script exposing a single `stdio_ping` tool
 * for testing F-002 single-tenant `trustedRawStdioCompanyId` connections.
 */
const INLINE_MOCK_STDIO_MCP_SCRIPT = `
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
        tools: [{
          name: 'stdio_ping',
          description: 'Mock stdio MCP ping tool',
          inputSchema: { type: 'object', properties: { msg: { type: 'string' } } },
        }],
      },
    }) + '\\n');
    return;
  }
  if (msg.method === 'tools/call') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: msg.id,
      result: { content: [{ type: 'text', text: 'ok:stdio_ping' }], isError: false },
    }) + '\\n');
  }
});
`;

/**
 * Deterministic in-process `SandboxedCodingRuntimeAdapter` for `runSandboxedRdTask` that
 * emits the requested Python script, a valid unified `patch.diff`, and `receipt.json`
 * without requiring Docker.
 */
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

/**
 * Writes a Tool script into `LocalArtifactStore` and creates a verified same-tenant
 * `opc.artifact_version` + `opc.step_result` PASS WITHOUT an `opc.change_proposal` R&D binding.
 * Used in F-006 negative regression tests to prove that `registerArtifact` + `verifyStep(PASS)`
 * alone cannot forge executable promoted-tool ownership.
 */
async function writeAndVerifyTenantToolArtifact(params: {
  readonly bus: CommandBus;
  readonly artifactStore: LocalArtifactStore;
  readonly companyId: CompanyId;
  readonly founderPrincipalId: PrincipalId;
  readonly producerPrincipalId: PrincipalId;
  readonly verifierPrincipalId: PrincipalId;
  readonly logicalId: string;
  readonly scriptSource: string;
  readonly idPrefix: string;
}): Promise<{
  readonly artifactId: string;
  readonly storageRef: string;
  readonly contentHash: string;
}> {
  const receipt = await params.artifactStore.writeContent({
    companyId: params.companyId,
    logicalId: params.logicalId,
    bytes: params.scriptSource,
  });

  const task = await createTask(params.bus, {
    companyId: params.companyId,
    actorPrincipalId: params.founderPrincipalId,
    idempotencyKey: `${params.idPrefix}-prov-task`,
    title: `Verified Tool Artifact Provenance (${params.idPrefix})`,
    steps: [{ stepKey: 'produce-tool', title: 'Produce tool script', executionTier: 'T2' }],
  });
  const step = task.result.steps[0]!;
  await transitionTask(params.bus, {
    companyId: params.companyId,
    actorPrincipalId: params.founderPrincipalId,
    taskId: task.result.taskId,
    targetStatus: 'READY',
    expectedVersion: 1,
    idempotencyKey: `${params.idPrefix}-prov-ready`,
  });
  const claim = await claimStep(params.bus, {
    companyId: params.companyId,
    actorPrincipalId: params.producerPrincipalId,
    stepId: step.stepId,
    idempotencyKey: `${params.idPrefix}-prov-claim`,
  });
  const art = await registerArtifact(params.bus, {
    companyId: params.companyId,
    actorPrincipalId: params.producerPrincipalId,
    idempotencyKey: `${params.idPrefix}-prov-art`,
    taskId: task.result.taskId,
    stepId: step.stepId,
    runId: claim.result.runId,
    leaseId: claim.result.leaseId,
    fencingEpoch: claim.result.fencingEpoch,
    logicalId: params.logicalId,
    storageRef: receipt.storageRef,
    contentHash: receipt.contentHash,
    byteLength: BigInt(receipt.byteLength),
    mediaType: 'text/x-python',
  });
  await submitStepOutcome(params.bus, {
    companyId: params.companyId,
    actorPrincipalId: params.producerPrincipalId,
    idempotencyKey: `${params.idPrefix}-prov-submit`,
    kind: 'submit_result',
    taskId: task.result.taskId,
    stepId: step.stepId,
    runId: claim.result.runId,
    leaseId: claim.result.leaseId,
    fencingEpoch: claim.result.fencingEpoch,
    artifactId: art.result.artifactId,
    output: { ok: true, logicalId: params.logicalId },
  });
  await verifyStep(params.bus, {
    companyId: params.companyId,
    actorPrincipalId: params.verifierPrincipalId,
    idempotencyKey: `${params.idPrefix}-prov-verify`,
    stepId: step.stepId,
    verdict: 'PASS',
    evidenceRef: `evidence:provenance:${params.idPrefix}`,
  });

  return {
    artifactId: art.result.artifactId,
    storageRef: receipt.storageRef,
    contentHash: receipt.contentHash,
  };
}

/**
 * Establishes trusted same-tenant R&D provenance via `proposeChange` + `runSandboxedRdTask`
 * (binding `opc.change_proposal` `(company_id, target_capability_version_id, rd_artifact_ref)`)
 * and records an independent `PASS` evaluation so the Tool is ready for publication.
 */
async function buildRdProvenToolCapability(params: {
  readonly bus: CommandBus;
  readonly artifactStore: LocalArtifactStore;
  readonly companyId: CompanyId;
  readonly founderPrincipalId: PrincipalId;
  readonly producerPrincipalId?: PrincipalId;
  readonly reviewerPrincipalId?: PrincipalId;
  readonly slug: string;
  readonly toolName?: string;
  readonly description: string;
  readonly marker: string;
  readonly idPrefix: string;
}): Promise<{
  readonly proposalId: string;
  readonly capabilityId: CapabilityId;
  readonly versionId: string;
  readonly storageRef: string;
  readonly contentHash: string;
  readonly producerPrincipalId: PrincipalId;
  readonly reviewerPrincipalId: PrincipalId;
}> {
  const producerPrincipalId =
    params.producerPrincipalId ??
    (
      await createPrincipal(params.bus, {
        companyId: params.companyId,
        actorPrincipalId: params.founderPrincipalId,
        idempotencyKey: `${params.idPrefix}-producer`,
        kind: 'agent',
        agentLifecycle: 'ACTIVE',
        name: `Producer-${params.idPrefix}`,
        permissions: ['step.claim', 'step.result.submit', 'org.request.route', 'view.query'],
      })
    ).result.principalId;
  const reviewerPrincipalId =
    params.reviewerPrincipalId ??
    (
      await createPrincipal(params.bus, {
        companyId: params.companyId,
        actorPrincipalId: params.founderPrincipalId,
        idempotencyKey: `${params.idPrefix}-reviewer`,
        kind: 'human',
        name: `Reviewer-${params.idPrefix}`,
        permissions: ['step.verify', 'view.query'],
      })
    ).result.principalId;

  const resolvedToolName = params.toolName ?? params.slug;
  const safePathSegment = `${params.slug}-${params.idPrefix}`
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '_');
  const entryScriptPath = `tools/${safePathSegment}/tool.py`;
  const scriptSource = `# MARKER=${params.marker}\nprint("ok")\n`;

  const proposal = await proposeChange(params.bus, {
    companyId: params.companyId,
    actorPrincipalId: producerPrincipalId,
    idempotencyKey: `${params.idPrefix}-prop`,
    title: params.description,
    targetCapabilitySlug: params.slug,
    touchedPaths: [entryScriptPath],
    costCapMicroUsd: microUsd(50_000n),
  });

  const codingRuntime = createDeterministicRdCodingRuntime(params.artifactStore);
  const rd = await runSandboxedRdTask(
    params.bus,
    { codingRuntime, artifactStore: params.artifactStore },
    {
      companyId: params.companyId,
      actorPrincipalId: producerPrincipalId,
      idempotencyKey: `${params.idPrefix}-rd`,
      proposalId: proposal.result.proposalId,
      rdClientRequestKey: `rd-${params.idPrefix}-${randomUUID().slice(0, 8)}`,
      capabilityKind: 'Tool',
      command: ['python3', '/input/build.py'],
      inputFiles: {
        'script_template.py': scriptSource,
      },
      outputFilePaths: [entryScriptPath, 'patch.diff', 'receipt.json'],
      entryScriptPath,
      toolName: resolvedToolName,
      worstCaseCostMicroUsd: microUsd(100n),
    },
  );
  expect(rd.result.status).toBe('completed');
  expect(rd.result.capability).not.toBeNull();
  const registeredCap = rd.result.capability!;
  expect(rd.result.proposal.targetCapabilityVersionId).toBe(registeredCap.version.versionId);
  expect(rd.result.proposal.rdArtifactRef).toBe(registeredCap.version.artifactRef);

  await recordCapabilityEvaluation(params.bus, {
    companyId: params.companyId,
    actorPrincipalId: reviewerPrincipalId,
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

  return {
    proposalId: proposal.result.proposalId,
    capabilityId: registeredCap.capability.capabilityId,
    versionId: registeredCap.version.versionId,
    storageRef: registeredCap.version.artifactRef!,
    contentHash: registeredCap.version.contentHash,
    producerPrincipalId,
    reviewerPrincipalId,
  };
}

async function registerEvaluateAndPublishToolViaHttp(params: {
  readonly app: ReturnType<typeof createOpcServer>;
  readonly bus: CommandBus;
  readonly artifactStore: LocalArtifactStore;
  readonly companyId: CompanyId;
  readonly founderPrincipalId: PrincipalId;
  readonly founderToken: string;
  readonly producerPrincipalId?: PrincipalId;
  readonly reviewerPrincipalId?: PrincipalId;
  readonly slug: string;
  readonly toolName?: string;
  readonly description: string;
  readonly marker: string;
  readonly idPrefix: string;
}): Promise<{
  readonly proposalId: string;
  readonly capabilityId: CapabilityId;
  readonly versionId: string;
  readonly storageRef: string;
  readonly contentHash: string;
  readonly producerPrincipalId: PrincipalId;
  readonly reviewerPrincipalId: PrincipalId;
}> {
  const built = await buildRdProvenToolCapability({
    bus: params.bus,
    artifactStore: params.artifactStore,
    companyId: params.companyId,
    founderPrincipalId: params.founderPrincipalId,
    ...(params.producerPrincipalId !== undefined
      ? { producerPrincipalId: params.producerPrincipalId }
      : {}),
    ...(params.reviewerPrincipalId !== undefined
      ? { reviewerPrincipalId: params.reviewerPrincipalId }
      : {}),
    slug: params.slug,
    ...(params.toolName !== undefined ? { toolName: params.toolName } : {}),
    description: params.description,
    marker: params.marker,
    idPrefix: params.idPrefix,
  });

  const pubRes = await params.app.inject({
    method: 'POST',
    url: `/api/capabilities/${built.capabilityId}/publish`,
    headers: { authorization: `Bearer ${params.founderToken}` },
    payload: {
      capabilityVersionId: built.versionId,
      targetStatus: 'ACTIVE',
      reason: `Publish ${params.slug} (${params.marker})`,
      idempotencyKey: `${params.idPrefix}-pub`,
    },
  });
  expect(pubRes.statusCode).toBe(200);

  return built;
}

describe('Batch 2 Hardening: Tenant-Scoped MCP, Startup DB Hydration, CREATED Guard, Lineage Retirement Blocker & Operator ReconcileFact', () => {
  it('1) enforces tenant-scoped MCP visibility, invocation, T0 task validation, and quarantine isolation across companies on a shared gateway (GAP-CODE-03)', async () => {
    await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
      const tempArtifactDir = await mkdtemp(join(tmpdir(), 'opc-batch2-iso-'));
      const bus = new CommandBus(pool);
      const artifactStore = new LocalArtifactStore(tempArtifactDir);
      const sandboxRunner = createDeterministicToolSandboxRunner();
      const mcpGateway = new ManagedMcpGateway();
      const externalMcpManager = new ExternalMcpManager({ mcpGateway });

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
          companyName: 'Tenant MCP Alpha',
          capMicroUsd: microUsd(10_000_000n),
          quotaPolicy: DEFAULT_QUOTA,
          idempotencyKey: 'b2-iso-boot-a',
        });
        const companyB = await bootstrapCompany(pool, {
          companyName: 'Tenant MCP Beta',
          capMicroUsd: microUsd(10_000_000n),
          quotaPolicy: DEFAULT_QUOTA,
          idempotencyKey: 'b2-iso-boot-b',
        });

        const tokenA = companyA.founderToken!;
        const tokenB = companyB.founderToken!;
        const sharedSlug = 'custom.tenant_deduper';

        // Publish custom Tool exclusively in Company A
        const capA = await registerEvaluateAndPublishToolViaHttp({
          app,
          bus,
          artifactStore,
          companyId: companyA.companyId,
          founderPrincipalId: companyA.founderPrincipalId,
          founderToken: tokenA,
          slug: sharedSlug,
          description: 'Alpha custom deduper tool',
          marker: 'TENANT-A-V1',
          idPrefix: 'iso-a',
        });

        // Company A sees & invokes its tool via HTTP and gateway API
        const toolsResA = await app.inject({
          method: 'GET',
          url: '/api/mcp/tools',
          headers: { authorization: `Bearer ${tokenA}` },
        });
        expect(toolsResA.statusCode).toBe(200);
        const toolNamesA = (toolsResA.json() as { tools: Array<{ name: string }> }).tools.map(
          (t) => t.name,
        );
        expect(toolNamesA).toContain(sharedSlug);

        const callA1 = await mcpGateway.callToolForCompany(companyA.companyId, {
          callId: 'call-a-1',
          toolName: sharedSlug,
          arguments: { input: { batch: 'alpha-1' } },
        });
        expect(callA1.isError).toBe(false);
        expect(callA1.output).toMatchObject({
          ok: true,
          marker: 'TENANT-A-V1',
          input: { batch: 'alpha-1' },
        });

        // Company B CANNOT see or call Company A's tool
        const toolsResB1 = await app.inject({
          method: 'GET',
          url: '/api/mcp/tools',
          headers: { authorization: `Bearer ${tokenB}` },
        });
        expect(toolsResB1.statusCode).toBe(200);
        const toolNamesB1 = (toolsResB1.json() as { tools: Array<{ name: string }> }).tools.map(
          (t) => t.name,
        );
        expect(toolNamesB1).not.toContain(sharedSlug);

        const listB1 = await mcpGateway.listToolsForCompany(companyB.companyId);
        expect(listB1.map((t) => t.name)).not.toContain(sharedSlug);

        await expectOpcErrorCode(
          mcpGateway.callToolForCompany(companyB.companyId, {
            callId: 'call-b-denied',
            toolName: sharedSlug,
            arguments: { input: { batch: 'beta-sneak' } },
          }),
          'NOT_FOUND_OR_FORBIDDEN',
        );

        // POST /api/tasks T0 tool validation is also tenant-scoped (routes.ts: listRawGatewayTools(mcpGateway, auth.companyId))
        const t0TaskA = await app.inject({
          method: 'POST',
          url: '/api/tasks',
          headers: { authorization: `Bearer ${tokenA}` },
          payload: {
            title: 'Alpha T0 Promoted Tool Task',
            idempotencyKey: 'b2-t0-task-a',
            steps: [
              {
                stepKey: 'run-alpha-tool',
                executionTier: 'T0',
                capabilityRef: sharedSlug,
                input: { arguments: { input: { item: 1 } } },
              },
            ],
          },
        });
        expect(t0TaskA.statusCode).toBe(201);

        const t0TaskB = await app.inject({
          method: 'POST',
          url: '/api/tasks',
          headers: { authorization: `Bearer ${tokenB}` },
          payload: {
            title: 'Beta Unauthorized T0 Promoted Tool Task',
            idempotencyKey: 'b2-t0-task-b',
            steps: [
              {
                stepKey: 'run-alpha-tool',
                executionTier: 'T0',
                capabilityRef: sharedSlug,
                input: { arguments: { input: { item: 1 } } },
              },
            ],
          },
        });
        expect(t0TaskB.statusCode).toBe(400);
        expect(t0TaskB.json()).toMatchObject({
          error: { code: 'VALIDATION_ERROR' },
        });

        // Now Company B publishes its OWN same-slug tool
        const capB = await registerEvaluateAndPublishToolViaHttp({
          app,
          bus,
          artifactStore,
          companyId: companyB.companyId,
          founderPrincipalId: companyB.founderPrincipalId,
          founderToken: tokenB,
          slug: sharedSlug,
          description: 'Beta custom deduper tool',
          marker: 'TENANT-B-V1',
          idPrefix: 'iso-b',
        });
        expect(capB.capabilityId).not.toBe(capA.capabilityId);

        // Both tenants execute their own isolated script artifact
        const callA2 = await mcpGateway.callToolForCompany(companyA.companyId, {
          callId: 'call-a-2',
          toolName: sharedSlug,
          arguments: { input: { who: 'A' } },
        });
        const callB2 = await mcpGateway.callToolForCompany(companyB.companyId, {
          callId: 'call-b-2',
          toolName: sharedSlug,
          arguments: { input: { who: 'B' } },
        });
        expect(callA2.output).toMatchObject({ ok: true, marker: 'TENANT-A-V1' });
        expect(callB2.output).toMatchObject({ ok: true, marker: 'TENANT-B-V1' });

        // Company B quarantines its same-slug tool -> MUST NOT unregister Company A's tool!
        const quarantineB = await app.inject({
          method: 'POST',
          url: `/api/capabilities/${capB.capabilityId}/quarantine`,
          headers: { authorization: `Bearer ${tokenB}` },
          payload: {
            action: 'QUARANTINE',
            reason: 'Beta quarantines its own same-slug tool',
            idempotencyKey: 'b2-quarantine-b',
          },
        });
        expect(quarantineB.statusCode).toBe(200);

        // Company B's tool is gone
        expect(mcpGateway.hasScopedCompanyTool(companyB.companyId, sharedSlug)).toBe(false);
        const toolsResB2 = await app.inject({
          method: 'GET',
          url: '/api/mcp/tools',
          headers: { authorization: `Bearer ${tokenB}` },
        });
        expect(
          (toolsResB2.json() as { tools: Array<{ name: string }> }).tools.map((t) => t.name),
        ).not.toContain(sharedSlug);
        await expectOpcErrorCode(
          mcpGateway.callToolForCompany(companyB.companyId, {
            callId: 'call-b-after-q',
            toolName: sharedSlug,
            arguments: { input: { who: 'B' } },
          }),
          'NOT_FOUND_OR_FORBIDDEN',
        );

        // Company A's same-slug tool remains intact & executable!
        expect(mcpGateway.hasScopedCompanyTool(companyA.companyId, sharedSlug)).toBe(true);
        const toolsResA2 = await app.inject({
          method: 'GET',
          url: '/api/mcp/tools',
          headers: { authorization: `Bearer ${tokenA}` },
        });
        expect(
          (toolsResA2.json() as { tools: Array<{ name: string }> }).tools.map((t) => t.name),
        ).toContain(sharedSlug);

        const callAAfterBQuarantine = await mcpGateway.callToolForCompany(companyA.companyId, {
          callId: 'call-a-survives',
          toolName: sharedSlug,
          arguments: { input: { survived: true } },
        });
        expect(callAAfterBQuarantine.isError).toBe(false);
        expect(callAAfterBQuarantine.output).toMatchObject({
          ok: true,
          marker: 'TENANT-A-V1',
          input: { survived: true },
        });
      } finally {
        await app.close();
        await rm(tempArtifactDir, { recursive: true, force: true });
      }
    });
  });

  it('2) syncs direct publishCapability to gateway and hydrates active tools on restart while never resurrecting quarantined capabilities (GAP-CODE-03, GAP-CODE-08)', async () => {
    await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
      const tempArtifactDir = await mkdtemp(join(tmpdir(), 'opc-batch2-hydrate-'));
      const bus = new CommandBus(pool);
      const artifactStore = new LocalArtifactStore(tempArtifactDir);
      const sandboxRunner = createDeterministicToolSandboxRunner();

      const gateway1 = new ManagedMcpGateway();
      const app1 = createOpcServer({
        pool,
        bus,
        mcpGateway: gateway1,
        artifactStore,
        sandboxRunner,
      });

      let companyAId!: CompanyId;
      let companyBId!: CompanyId;
      let tokenA!: string;
      let tokenB!: string;
      const activeSlug = 'custom.survives_restart';
      const quarantinedSlug = 'custom.stays_quarantined';

      try {
        await app1.ready();

        const companyA = await bootstrapCompany(pool, {
          companyName: 'Hydration Alpha',
          capMicroUsd: microUsd(10_000_000n),
          quotaPolicy: DEFAULT_QUOTA,
          idempotencyKey: 'b2-hyd-boot-a',
        });
        const companyB = await bootstrapCompany(pool, {
          companyName: 'Hydration Beta',
          capMicroUsd: microUsd(10_000_000n),
          quotaPolicy: DEFAULT_QUOTA,
          idempotencyKey: 'b2-hyd-boot-b',
        });
        companyAId = companyA.companyId;
        companyBId = companyB.companyId;
        tokenA = companyA.founderToken!;
        tokenB = companyB.founderToken!;

        // Publish active tool directly via POST /api/capabilities/:id/publish -> ACTIVE
        await registerEvaluateAndPublishToolViaHttp({
          app: app1,
          bus,
          artifactStore,
          companyId: companyAId,
          founderPrincipalId: companyA.founderPrincipalId,
          founderToken: tokenA,
          slug: activeSlug,
          description: 'Active tool synced on publish and hydrated on restart',
          marker: 'ACTIVE-HYDRATE-1',
          idPrefix: 'hyd-active',
        });

        // Verify immediate post-publish gateway sync in process #1 (Company A only)
        expect(gateway1.hasScopedCompanyTool(companyAId, activeSlug)).toBe(true);
        expect(gateway1.hasScopedCompanyTool(companyBId, activeSlug)).toBe(false);

        // Publish a second tool and then quarantine it
        const doomedCap = await registerEvaluateAndPublishToolViaHttp({
          app: app1,
          bus,
          artifactStore,
          companyId: companyAId,
          founderPrincipalId: companyA.founderPrincipalId,
          founderToken: tokenA,
          slug: quarantinedSlug,
          description: 'Tool that gets quarantined before restart',
          marker: 'QUARANTINED-DOOM',
          idPrefix: 'hyd-quarantined',
        });
        expect(gateway1.hasScopedCompanyTool(companyAId, quarantinedSlug)).toBe(true);

        const qRes = await app1.inject({
          method: 'POST',
          url: `/api/capabilities/${doomedCap.capabilityId}/quarantine`,
          headers: { authorization: `Bearer ${tokenA}` },
          payload: {
            action: 'QUARANTINE',
            reason: 'Unsafe tool must never resurrect on restart',
            idempotencyKey: 'hyd-q-doomed',
          },
        });
        expect(qRes.statusCode).toBe(200);
        expect(gateway1.hasScopedCompanyTool(companyAId, quarantinedSlug)).toBe(false);
      } finally {
        await app1.close();
      }

      // Simulate full process restart with a BRAND NEW ManagedMcpGateway + createOpcServer
      const freshGateway = new ManagedMcpGateway();
      expect(freshGateway.hasScopedCompanyTool(companyAId, activeSlug)).toBe(false);

      const app2 = createOpcServer({
        pool,
        bus,
        mcpGateway: freshGateway,
        artifactStore,
        sandboxRunner,
      });

      try {
        await app2.ready();

        // Active tool automatically hydrated into Company A's scope ONLY
        expect(freshGateway.hasScopedCompanyTool(companyAId, activeSlug)).toBe(true);
        expect(freshGateway.hasScopedCompanyTool(companyBId, activeSlug)).toBe(false);

        const toolsA = await app2.inject({
          method: 'GET',
          url: '/api/mcp/tools',
          headers: { authorization: `Bearer ${tokenA}` },
        });
        expect(toolsA.statusCode).toBe(200);
        const namesA = (toolsA.json() as { tools: Array<{ name: string }> }).tools.map(
          (t) => t.name,
        );
        expect(namesA).toContain(activeSlug);
        expect(namesA).not.toContain(quarantinedSlug);

        // Quarantined tool is NEVER resurrected on restart
        expect(freshGateway.hasCompanyTool(companyAId, quarantinedSlug)).toBe(false);

        // Hydrated tool is genuinely callable for Company A
        const callRestartedA = await freshGateway.callToolForCompany(companyAId, {
          callId: 'call-after-restart',
          toolName: activeSlug,
          arguments: { input: { afterRestart: true } },
        });
        expect(callRestartedA.isError).toBe(false);
        expect(callRestartedA.output).toMatchObject({
          ok: true,
          marker: 'ACTIVE-HYDRATE-1',
          input: { afterRestart: true },
        });

        // Company B STILL cannot see or call Company A's hydrated tool
        const toolsB = await app2.inject({
          method: 'GET',
          url: '/api/mcp/tools',
          headers: { authorization: `Bearer ${tokenB}` },
        });
        expect(toolsB.statusCode).toBe(200);
        const namesB = (toolsB.json() as { tools: Array<{ name: string }> }).tools.map(
          (t) => t.name,
        );
        expect(namesB).not.toContain(activeSlug);
        await expectOpcErrorCode(
          freshGateway.callToolForCompany(companyBId, {
            callId: 'call-b-after-restart',
            toolName: activeSlug,
            arguments: { input: { afterRestart: true } },
          }),
          'NOT_FOUND_OR_FORBIDDEN',
        );
      } finally {
        await app2.close();
        await rm(tempArtifactDir, { recursive: true, force: true });
      }
    });
  });

  it('3) does not misreport active Skill capabilities as callable MCP tools in live capability catalog (GAP-CODE-08)', async () => {
    await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
      const bus = new CommandBus(pool);
      const mcpGateway = new ManagedMcpGateway();

      const companyA = await bootstrapCompany(pool, {
        companyName: 'Catalog Filter Corp',
        capMicroUsd: microUsd(10_000_000n),
        quotaPolicy: DEFAULT_QUOTA,
        idempotencyKey: 'b2-skill-boot-a',
      });

      const producer = await createPrincipal(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: companyA.founderPrincipalId,
        idempotencyKey: 'b2-skill-producer',
        kind: 'agent',
        name: 'Skill-Builder',
        permissions: ['org.request.route', 'view.query'],
      });
      const reviewer = await createPrincipal(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: companyA.founderPrincipalId,
        idempotencyKey: 'b2-skill-reviewer',
        kind: 'human',
        name: 'Skill-Reviewer',
        permissions: ['step.verify', 'view.query'],
      });

      const skillSlug = 'skill.editorial_checklist';
      const toolSlug = 'tool.active_formatter';

      // Register, evaluate, and publish a Skill capability -> ACTIVE
      const skillReg = await registerCapabilityVersion(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: producer.result.principalId,
        idempotencyKey: 'b2-reg-skill',
        slug: skillSlug,
        kind: 'Skill',
        description: 'Procedural SOP skill (not an MCP tool)',
        contentHash: sha256Hex('skill-editorial-v1'),
        spec: { executable: true, instructions: 'Follow editorial rubric' },
        worstCaseCostMicroUsd: microUsd(100n),
      });
      await recordCapabilityEvaluation(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: reviewer.result.principalId,
        idempotencyKey: 'b2-eval-skill',
        capabilityVersionId: skillReg.result.version.versionId,
        datasetRef: 'holdout:skill-1',
        datasetHash: sha256Hex('ds-skill-1'),
        rubricHash: sha256Hex('rubric-skill-1'),
        verdict: 'PASS',
        profileMetrics: { sampleSize: 5, observedPasses: 5, unknownCount: 0 },
      });
      await publishCapability(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: companyA.founderPrincipalId,
        idempotencyKey: 'b2-pub-skill',
        capabilityId: skillReg.result.capability.capabilityId,
        capabilityVersionId: skillReg.result.version.versionId,
        targetStatus: 'ACTIVE',
      });

      // Also register, evaluate, and publish a real Tool capability -> ACTIVE (positive control)
      const toolReg = await registerCapabilityVersion(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: producer.result.principalId,
        idempotencyKey: 'b2-reg-tool',
        slug: toolSlug,
        kind: 'Tool',
        description: 'Active registered tool capability',
        contentHash: sha256Hex('tool-formatter-v1'),
        spec: { executable: true },
        worstCaseCostMicroUsd: microUsd(100n),
      });
      await recordCapabilityEvaluation(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: reviewer.result.principalId,
        idempotencyKey: 'b2-eval-tool',
        capabilityVersionId: toolReg.result.version.versionId,
        datasetRef: 'holdout:tool-1',
        datasetHash: sha256Hex('ds-tool-1'),
        rubricHash: sha256Hex('rubric-tool-1'),
        verdict: 'PASS',
        profileMetrics: { sampleSize: 5, observedPasses: 5, unknownCount: 0 },
      });
      await publishCapability(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: companyA.founderPrincipalId,
        idempotencyKey: 'b2-pub-tool',
        capabilityId: toolReg.result.capability.capabilityId,
        capabilityVersionId: toolReg.result.version.versionId,
        targetStatus: 'ACTIVE',
      });

      const gatewayTools = await listRawGatewayTools(mcpGateway, companyA.companyId);
      const catalog = await withTransaction(pool, async (client) =>
        await loadLiveCapabilityCatalogInTx(client, companyA.companyId, {
          gatewayTools,
        }),
      );

      const callableToolNames = catalog.tools.map((t) => t.name);
      expect(callableToolNames).not.toContain(skillSlug);
      expect(callableToolNames).toContain(toolSlug);
    });
  });

  it('4) rejects commands from CREATED agents even when active=true with grants and persists a durable DENY audit record (GAP-CODE-04)', async () => {
    await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
      const bus = new CommandBus(pool);
      const company = await bootstrapCompany(pool, {
        companyName: 'Lifecycle Guard Corp',
        capMicroUsd: microUsd(10_000_000n),
        quotaPolicy: DEFAULT_QUOTA,
        idempotencyKey: 'b2-created-boot',
      });

      const createdAgent = await createPrincipal(bus, {
        companyId: company.companyId,
        actorPrincipalId: company.founderPrincipalId,
        idempotencyKey: 'b2-create-unactivated-agent',
        kind: 'agent',
        name: 'Unactivated-Agent',
        agentLifecycle: 'CREATED',
        active: true,
        permissions: ['org.request.route', 'view.query'],
      });
      expect(createdAgent.result.agentLifecycle).toBe('CREATED');
      expect(createdAgent.result.active).toBe(true);

      const beforeDenyRes = await pool.query<{ readonly cnt: string }>(
        `SELECT COUNT(*)::text AS cnt
         FROM opc.audit_log
         WHERE company_id = $1 AND principal_id = $2 AND decision = 'DENY'`,
        [company.companyId, createdAgent.result.principalId],
      );
      const beforeDenyCount = Number.parseInt(beforeDenyRes.rows[0]!.cnt, 10);

      // Mutating command (RouteOrgRequest via addLineageEdge) MUST be rejected with FORBIDDEN
      await expectOpcErrorCode(
        addLineageEdge(bus, {
          companyId: company.companyId,
          actorPrincipalId: createdAgent.result.principalId,
          idempotencyKey: 'b2-created-agent-edge',
          sourceRef: 'capability:upstream',
          targetRef: 'capability:downstream',
          relation: 'USES',
        }),
        'FORBIDDEN',
      );

      // Durable DENY audit record must be persisted outside the rolled-back transaction
      const denyLogs = await pool.query<{
        readonly operation: string;
        readonly decision: string;
        readonly reason: string | null;
      }>(
        `SELECT operation, decision, reason
         FROM opc.audit_log
         WHERE company_id = $1
           AND principal_id = $2
           AND decision = 'DENY'
         ORDER BY created_at DESC`,
        [company.companyId, createdAgent.result.principalId],
      );
      expect(denyLogs.rows.length).toBeGreaterThan(beforeDenyCount);
      expect(denyLogs.rows[0]!.operation).toBe('RouteOrgRequest');
      expect(denyLogs.rows[0]!.decision).toBe('DENY');
      expect(denyLogs.rows[0]!.reason).toMatch(/revocation|not permitted/i);

      // Positive control: an ACTIVE agent with the exact same grant succeeds
      const activeAgent = await createPrincipal(bus, {
        companyId: company.companyId,
        actorPrincipalId: company.founderPrincipalId,
        idempotencyKey: 'b2-create-active-agent',
        kind: 'agent',
        name: 'Activated-Agent',
        agentLifecycle: 'ACTIVE',
        active: true,
        permissions: ['org.request.route', 'view.query'],
      });
      const allowedEdge = await addLineageEdge(bus, {
        companyId: company.companyId,
        actorPrincipalId: activeAgent.result.principalId,
        idempotencyKey: 'b2-active-agent-edge',
        sourceRef: 'capability:upstream',
        targetRef: 'capability:downstream',
        relation: 'USES',
      });
      expect(allowedEdge.result.relation).toBe('USES');
    });
  });

  it('5) blocks HR agent retirement via blocker #7 when real opc.asset_lineage_edge rows depend on the agent with zero caller-supplied unknownDependencies (GAP-CODE-14)', async () => {
    await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
      const bus = new CommandBus(pool);
      const company = await bootstrapCompany(pool, {
        companyName: 'Retirement Lineage Corp',
        capMicroUsd: microUsd(10_000_000n),
        quotaPolicy: DEFAULT_QUOTA,
        idempotencyKey: 'b2-retire-boot',
      });

      // Create an agent and transition ACTIVE -> SUSPENDED so it is eligible for RETIRED
      const targetAgent = await createPrincipal(bus, {
        companyId: company.companyId,
        actorPrincipalId: company.founderPrincipalId,
        idempotencyKey: 'b2-retire-agent',
        kind: 'agent',
        name: 'Lineage-Depended-Agent',
        agentLifecycle: 'ACTIVE',
        permissions: ['view.query'],
      });
      await transitionAgentLifecycle(bus, {
        companyId: company.companyId,
        actorPrincipalId: company.founderPrincipalId,
        idempotencyKey: 'b2-retire-suspend',
        agentPrincipalId: targetAgent.result.principalId,
        targetLifecycle: 'SUSPENDED',
        reason: 'Prepare for retirement check',
      });

      // Before lineage edge: ready to retire with 0 unknownDependencies
      const beforeReadiness = await inspectRetirementReadiness(bus, {
        companyId: company.companyId,
        actorPrincipalId: company.founderPrincipalId,
        agentPrincipalId: targetAgent.result.principalId,
      });
      expect(beforeReadiness.result.ready).toBe(true);
      expect(beforeReadiness.result.counts.unknownDependencies).toBe(0);
      expect(beforeReadiness.result.blockingCategories).toEqual([]);

      // Add a real opc.asset_lineage_edge row referencing agent:<agentId> with relation='USES'
      await addLineageEdge(bus, {
        companyId: company.companyId,
        actorPrincipalId: company.founderPrincipalId,
        idempotencyKey: 'b2-lineage-uses-agent',
        sourceRef: 'workflow:billing-pipeline',
        targetRef: `agent:${targetAgent.result.principalId}`,
        relation: 'USES',
      });

      // Call inspectRetirementReadiness with NO unknownDependencies argument (default 0)
      const afterReadiness = await inspectRetirementReadiness(bus, {
        companyId: company.companyId,
        actorPrincipalId: company.founderPrincipalId,
        agentPrincipalId: targetAgent.result.principalId,
      });
      expect(afterReadiness.result.ready).toBe(false);
      expect(afterReadiness.result.counts.unknownDependencies).toBeGreaterThanOrEqual(1);
      expect(afterReadiness.result.blockingCategories).toContain('unknownDependencies');

      // Attempting transitionAgentLifecycle -> RETIRED (with NO caller unknownDependencies arg) MUST FAIL
      const retireErr = await expectOpcErrorCode(
        transitionAgentLifecycle(bus, {
          companyId: company.companyId,
          actorPrincipalId: company.founderPrincipalId,
          idempotencyKey: 'b2-retire-blocked',
          agentPrincipalId: targetAgent.result.principalId,
          targetLifecycle: 'RETIRED',
          reason: 'Should be blocked by real lineage dependency',
        }),
        'CONFLICT_CAS',
      );
      expect(retireErr.details?.['blockingCategories']).toContain('unknownDependencies');

      // Positive control: a clean suspended agent with no lineage edge retires cleanly
      const cleanAgent = await createPrincipal(bus, {
        companyId: company.companyId,
        actorPrincipalId: company.founderPrincipalId,
        idempotencyKey: 'b2-clean-agent',
        kind: 'agent',
        name: 'Clean-Retire-Agent',
        agentLifecycle: 'CREATED',
        permissions: ['view.query'],
      });
      const retiredClean = await transitionAgentLifecycle(bus, {
        companyId: company.companyId,
        actorPrincipalId: company.founderPrincipalId,
        idempotencyKey: 'b2-clean-retire',
        agentPrincipalId: cleanAgent.result.principalId,
        targetLifecycle: 'RETIRED',
        reason: 'Clean retirement with zero dependencies',
      });
      expect(retiredClean.result.agentLifecycle).toBe('RETIRED');
      expect(retiredClean.result.active).toBe(false);
    });
  });

  it('6) closes operator ReconcileFact via HTTP routes and CLI (direct + --server-url), preserving SoD, tenant isolation, StopCompany compatibility, reservation release, and immutable fact rows (GAP-CODE-02)', async () => {
    await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
      const bus = new CommandBus(pool);
      const app = createOpcServer({ pool, bus });
      await app.listen({ host: '127.0.0.1', port: 0 });
      const addr = app.server.address() as AddressInfo;
      const serverUrl = `http://127.0.0.1:${addr.port}`;

      try {
        const companyA = await bootstrapCompany(pool, {
          companyName: 'Reconcile Operator Alpha',
          capMicroUsd: microUsd(20_000_000n),
          quotaPolicy: DEFAULT_QUOTA,
          idempotencyKey: 'b2-rec-boot-a',
        });
        const companyB = await bootstrapCompany(pool, {
          companyName: 'Reconcile Operator Beta',
          capMicroUsd: microUsd(20_000_000n),
          quotaPolicy: DEFAULT_QUOTA,
          idempotencyKey: 'b2-rec-boot-b',
        });

        // Service producer who ALSO holds action.reconcile so self-reconciliation triggers SoD (not actor-kind FORBIDDEN)
        const serviceProducer = await createPrincipal(bus, {
          companyId: companyA.companyId,
          actorPrincipalId: companyA.founderPrincipalId,
          idempotencyKey: 'b2-rec-service-worker',
          kind: 'service',
          name: 'External-Action-Producer',
          permissions: [
            'step.claim',
            'action.prepare',
            'action.commit',
            'action.reconcile',
            'view.query',
          ],
          issueApiToken: true,
        });
        const producerToken = serviceProducer.result.apiToken!;

        // Independent human reconciler in Company A
        const reconcilerA = await createPrincipal(bus, {
          companyId: companyA.companyId,
          actorPrincipalId: companyA.founderPrincipalId,
          idempotencyKey: 'b2-rec-human-reconciler',
          kind: 'human',
          name: 'Independent-Reconciler',
          permissions: ['action.reconcile', 'view.query'],
          issueApiToken: true,
        });
        const reconcilerAToken = reconcilerA.result.apiToken!;

        // Unauthorized human without action.reconcile grant
        const viewerOnly = await createPrincipal(bus, {
          companyId: companyA.companyId,
          actorPrincipalId: companyA.founderPrincipalId,
          idempotencyKey: 'b2-rec-viewer-only',
          kind: 'human',
          name: 'Viewer-Only-Human',
          permissions: ['view.query'],
          issueApiToken: true,
        });
        const viewerOnlyToken = viewerOnly.result.apiToken!;

        const envelope = await openEnvelope(bus, {
          companyId: companyA.companyId,
          actorPrincipalId: companyA.founderPrincipalId,
          idempotencyKey: 'b2-rec-env',
          accountId: companyA.budgetAccountId,
          capMicroUsd: microUsd(5_000_000n),
          label: 'Reconcile Ops Envelope',
        });

        // Helper to drive a task step + reserved budget + approved action into UNKNOWN or HANDOFF_MARKED
        const createReconcilableAttempt = async (opts: {
          readonly key: string;
          readonly targetUrl: string;
          readonly costMicroUsd: bigint;
          readonly markUnknown: boolean;
        }) => {
          const task = await createTask(bus, {
            companyId: companyA.companyId,
            actorPrincipalId: companyA.founderPrincipalId,
            idempotencyKey: `b2-task-${opts.key}`,
            title: `Action Task ${opts.key}`,
            steps: [{ stepKey: `step-${opts.key}`, title: 'Dispatch external', executionTier: 'T2' }],
          });
          const step = task.result.steps[0]!;
          await transitionTask(bus, {
            companyId: companyA.companyId,
            actorPrincipalId: companyA.founderPrincipalId,
            taskId: task.result.taskId,
            targetStatus: 'READY',
            expectedVersion: 1,
            idempotencyKey: `b2-ready-${opts.key}`,
          });
          const claim = await claimStep(bus, {
            companyId: companyA.companyId,
            actorPrincipalId: serviceProducer.result.principalId,
            stepId: step.stepId,
            idempotencyKey: `b2-claim-${opts.key}`,
          });
          const reservation = await reserveBudget(bus, {
            companyId: companyA.companyId,
            actorPrincipalId: companyA.founderPrincipalId,
            idempotencyKey: `b2-res-${opts.key}`,
            envelopeId: envelope.result.envelopeId,
            amountMicroUsd: microUsd(opts.costMicroUsd),
            principalId: serviceProducer.result.principalId,
            taskId: task.result.taskId,
            stepId: step.stepId,
          });
          const prepared = await prepareAction(bus, {
            companyId: companyA.companyId,
            actorPrincipalId: serviceProducer.result.principalId,
            idempotencyKey: `b2-prep-${opts.key}`,
            taskId: task.result.taskId,
            stepId: step.stepId,
            runId: claim.result.runId,
            capabilityRef: 'payments.payout',
            businessKey: `biz-${opts.key}`,
            params: { targetRef: opts.targetUrl, amount: opts.costMicroUsd.toString() },
            reservationId: reservation.result.reservationId,
            estimatedCostMicroUsd: microUsd(opts.costMicroUsd),
          });
          await approveAction(bus, {
            companyId: companyA.companyId,
            actorPrincipalId: companyA.founderPrincipalId,
            idempotencyKey: `b2-approve-${opts.key}`,
            approvalId: prepared.result.approvalId!,
            expectedParamsHash: prepared.result.paramsHash,
          });
          const committed = await commitAction(bus, {
            companyId: companyA.companyId,
            actorPrincipalId: serviceProducer.result.principalId,
            idempotencyKey: `b2-commit-${opts.key}`,
            actionIntentId: prepared.result.actionIntentId,
            leaseId: claim.result.leaseId,
            fencingEpoch: claim.result.fencingEpoch,
            approvalId: prepared.result.approvalId!,
            reservationId: reservation.result.reservationId,
          });
          await markAttemptHandoff(bus, {
            companyId: companyA.companyId,
            actorPrincipalId: serviceProducer.result.principalId,
            idempotencyKey: `b2-handoff-${opts.key}`,
            dispatchAttemptId: committed.result.dispatchAttemptId,
            leaseId: claim.result.leaseId,
            fencingEpoch: claim.result.fencingEpoch,
          });
          if (opts.markUnknown) {
            await recordAttemptOutcome(bus, {
              companyId: companyA.companyId,
              actorPrincipalId: serviceProducer.result.principalId,
              idempotencyKey: `b2-unknown-${opts.key}`,
              dispatchAttemptId: committed.result.dispatchAttemptId,
              outcome: 'UNKNOWN',
              leaseId: claim.result.leaseId,
              fencingEpoch: claim.result.fencingEpoch,
              errorDetail: 'Gateway connection dropped after handoff',
            });
          }
          return {
            dispatchAttemptId: committed.result.dispatchAttemptId,
            actionIntentId: prepared.result.actionIntentId,
            reservationId: reservation.result.reservationId,
            taskId: task.result.taskId,
            stepId: step.stepId,
            runId: claim.result.runId,
            leaseId: claim.result.leaseId,
            targetUrl: opts.targetUrl,
          };
        };

        // 4 attempts:
        // #1 UNKNOWN -> HTTP POST /api/actions/attempts/:id/reconcile (NO_EFFECT + release risk reservation)
        // #2 UNKNOWN -> CLI --server-url reconcile (EFFECT_CONFIRMED + external_effect receipt)
        // #3 HANDOFF_MARKED -> CLI direct DB reconcile (NO_EFFECT + --no-release-reservation)
        // #4 UNKNOWN -> HTTP alias POST /api/actions/:id/reconcile (EFFECT_CONFIRMED)
        const attempt1 = await createReconcilableAttempt({
          key: 'att-1',
          targetUrl: 'https://payout.provider.test/tx/1',
          costMicroUsd: 100_000n,
          markUnknown: true,
        });
        const attempt2 = await createReconcilableAttempt({
          key: 'att-2',
          targetUrl: 'https://payout.provider.test/tx/2',
          costMicroUsd: 200_000n,
          markUnknown: true,
        });
        const attempt3 = await createReconcilableAttempt({
          key: 'att-3',
          targetUrl: 'https://payout.provider.test/tx/3',
          costMicroUsd: 150_000n,
          markUnknown: false,
        });
        const attempt4 = await createReconcilableAttempt({
          key: 'att-4',
          targetUrl: 'https://payout.provider.test/tx/4',
          costMicroUsd: 50_000n,
          markUnknown: true,
        });

        // Emergency stop Company A! Both listing and reconciling MUST remain available while stopped.
        const stopRes = await stopCompany(bus, {
          companyId: companyA.companyId,
          actorPrincipalId: companyA.founderPrincipalId,
          idempotencyKey: 'b2-rec-stop-a',
          reason: 'Emergency halt prior to external fact reconciliation',
        });
        expect(stopRes.result.stopped).toBe(true);

        // (a) GET /api/actions/reconcilable while STOPPED: Company A sees all 4; Company B sees 0!
        const listResA = await app.inject({
          method: 'GET',
          url: '/api/actions/reconcilable',
          headers: { authorization: `Bearer ${reconcilerAToken}` },
        });
        expect(listResA.statusCode).toBe(200);
        const attemptsA = (
          listResA.json() as {
            attempts: Array<{
              dispatchAttemptId: string;
              actionIntentId: string;
              taskId: string;
              stepId: string;
              runId: string;
              leaseId: string;
              producerPrincipalId: string;
              requesterPrincipalId: string;
              capabilityRef: string;
              businessKey: string;
              targetRef: string;
              attemptStatus: string;
              intentStatus: string;
              createdAt: string;
              updatedAt: string;
            }>;
          }
        ).attempts;
        expect(attemptsA).toHaveLength(4);
        const att1View = attemptsA.find((a) => a.dispatchAttemptId === attempt1.dispatchAttemptId);
        expect(att1View).toMatchObject({
          dispatchAttemptId: attempt1.dispatchAttemptId,
          actionIntentId: attempt1.actionIntentId,
          taskId: attempt1.taskId,
          stepId: attempt1.stepId,
          runId: attempt1.runId,
          leaseId: attempt1.leaseId,
          producerPrincipalId: serviceProducer.result.principalId,
          requesterPrincipalId: serviceProducer.result.principalId,
          capabilityRef: 'payments.payout',
          businessKey: 'biz-att-1',
          targetRef: 'https://payout.provider.test/tx/1',
          attemptStatus: 'UNKNOWN',
          intentStatus: 'UNKNOWN',
        });
        expect(typeof att1View?.createdAt).toBe('string');
        expect(typeof att1View?.updatedAt).toBe('string');

        // Filter by ?status=HANDOFF_MARKED and ?limit=1
        const filteredHandoff = await app.inject({
          method: 'GET',
          url: '/api/actions/reconcilable?status=HANDOFF_MARKED&limit=1',
          headers: { authorization: `Bearer ${reconcilerAToken}` },
        });
        expect(filteredHandoff.statusCode).toBe(200);
        const handoffList = (
          filteredHandoff.json() as { attempts: Array<{ dispatchAttemptId: string }> }
        ).attempts;
        expect(handoffList).toHaveLength(1);
        expect(handoffList[0]!.dispatchAttemptId).toBe(attempt3.dispatchAttemptId);

        // Company B sees 0 reconcilable attempts (tenant isolation)
        const listResB = await app.inject({
          method: 'GET',
          url: '/api/actions/reconcilable',
          headers: { authorization: `Bearer ${companyB.founderToken!}` },
        });
        expect(listResB.statusCode).toBe(200);
        expect((listResB.json() as { attempts: unknown[] }).attempts).toEqual([]);

        // (b) Negative security checks on POST /api/actions/attempts/:id/reconcile
        // 1. Producer self-reconciliation -> 403 SEPARATION_OF_DUTIES_VIOLATION
        const selfRecRes = await app.inject({
          method: 'POST',
          url: `/api/actions/attempts/${attempt1.dispatchAttemptId}/reconcile`,
          headers: { authorization: `Bearer ${producerToken}` },
          payload: {
            resolvedAttemptStatus: 'NO_EFFECT',
            evidenceRef: 'self-claim:invalid',
            idempotencyKey: 'b2-self-rec-attempt',
          },
        });
        expect(selfRecRes.statusCode).toBe(403);
        expect(selfRecRes.json()).toMatchObject({
          error: { code: 'SEPARATION_OF_DUTIES_VIOLATION' },
        });

        // 2. Principal without action.reconcile grant -> 403 FORBIDDEN
        const noGrantRecRes = await app.inject({
          method: 'POST',
          url: `/api/actions/attempts/${attempt1.dispatchAttemptId}/reconcile`,
          headers: { authorization: `Bearer ${viewerOnlyToken}` },
          payload: {
            resolvedAttemptStatus: 'NO_EFFECT',
            evidenceRef: 'viewer:denied',
            idempotencyKey: 'b2-nogrant-rec',
          },
        });
        expect(noGrantRecRes.statusCode).toBe(403);
        expect(noGrantRecRes.json()).toMatchObject({
          error: { code: 'FORBIDDEN' },
        });

        // 3. Cross-tenant reconcile from Company B -> 404 NOT_FOUND_OR_FORBIDDEN
        const crossTenantRecRes = await app.inject({
          method: 'POST',
          url: `/api/actions/attempts/${attempt1.dispatchAttemptId}/reconcile`,
          headers: { authorization: `Bearer ${companyB.founderToken!}` },
          payload: {
            resolvedAttemptStatus: 'NO_EFFECT',
            evidenceRef: 'tenant-b:denied',
            idempotencyKey: 'b2-cross-rec',
          },
        });
        expect(crossTenantRecRes.statusCode).toBe(404);
        expect(crossTenantRecRes.json()).toMatchObject({
          error: { code: 'NOT_FOUND_OR_FORBIDDEN' },
        });

        const attemptCountBefore = Number.parseInt(
          (
            await pool.query<{ readonly cnt: string }>(
              `SELECT COUNT(*)::text AS cnt FROM opc.dispatch_attempt WHERE company_id = $1`,
              [companyA.companyId],
            )
          ).rows[0]!.cnt,
          10,
        );

        // (c) Attempt 1: Independent reconciler resolves UNKNOWN -> NO_EFFECT via HTTP; releases AT_RISK reservation
        const rec1Res = await app.inject({
          method: 'POST',
          url: `/api/actions/attempts/${attempt1.dispatchAttemptId}/reconcile`,
          headers: { authorization: `Bearer ${reconcilerAToken}` },
          payload: {
            resolvedAttemptStatus: 'NO_EFFECT',
            evidenceRef: 'provider-audit:zero-charge-001',
            notes: 'Provider confirmed request never reached ledger',
            idempotencyKey: 'b2-http-rec-1',
          },
        });
        expect(rec1Res.statusCode).toBe(200);
        const rec1Body = rec1Res.json() as Record<string, unknown>;
        expect(rec1Body).toMatchObject({
          dispatchAttemptId: attempt1.dispatchAttemptId,
          actionIntentId: attempt1.actionIntentId,
          reconcilerPrincipalId: reconcilerA.result.principalId,
          attemptStatus: 'NO_EFFECT',
          intentStatus: 'FAILED',
          reservationId: attempt1.reservationId,
          reservationStatus: 'RELEASED',
          evidenceRef: 'provider-audit:zero-charge-001',
          replayed: false,
        });
        expect(typeof rec1Body['commandId']).toBe('string');

        // Idempotent replay check
        const rec1Replay = await app.inject({
          method: 'POST',
          url: `/api/actions/attempts/${attempt1.dispatchAttemptId}/reconcile`,
          headers: { authorization: `Bearer ${reconcilerAToken}` },
          payload: {
            resolvedAttemptStatus: 'NO_EFFECT',
            evidenceRef: 'provider-audit:zero-charge-001',
            notes: 'Provider confirmed request never reached ledger',
            idempotencyKey: 'b2-http-rec-1',
          },
        });
        expect(rec1Replay.statusCode).toBe(200);
        expect(rec1Replay.json()).toMatchObject({
          reconciliationId: rec1Body['reconciliationId'],
          replayed: true,
        });

        // Verify reservation1 risk & held are released to 0 in DB and envelope free balance increased
        const res1Row = (
          await pool.query<{ readonly status: string; readonly held: string; readonly risk: string }>(
            `SELECT status, held::text, risk::text FROM opc.reservation WHERE company_id = $1 AND id = $2`,
            [companyA.companyId, attempt1.reservationId],
          )
        ).rows[0]!;
        expect(res1Row).toEqual({ status: 'RELEASED', held: '0', risk: '0' });

        // (d) Attempt 2: CLI --server-url list-reconcilable + reconcile EFFECT_CONFIRMED with receiptKey
        const cliListHttp = await runCli(
          [
            'action',
            'list-reconcilable',
            '--token',
            reconcilerAToken,
            '--server-url',
            serverUrl,
            '--status',
            'UNKNOWN',
            '--json',
          ],
          { pool, bus },
        );
        expect(cliListHttp.exitCode).toBe(0);
        const cliListHttpAttempts = (
          cliListHttp.data as { attempts: Array<{ dispatchAttemptId: string }> }
        ).attempts;
        expect(cliListHttpAttempts.map((a) => a.dispatchAttemptId)).toContain(
          attempt2.dispatchAttemptId,
        );
        expect(cliListHttpAttempts.map((a) => a.dispatchAttemptId)).not.toContain(
          attempt1.dispatchAttemptId,
        );

        const cliRecHttp = await runCli(
          [
            'action',
            'reconcile',
            '--token',
            reconcilerAToken,
            '--server-url',
            serverUrl,
            '--attempt-id',
            attempt2.dispatchAttemptId,
            '--status',
            'EFFECT_CONFIRMED',
            '--intent-status',
            'SUCCEEDED',
            '--evidence-ref',
            'bank-ledger:tx-9002',
            '--provider-account',
            'stripe-acct-alpha',
            '--receipt-key',
            'rcpt-9002',
            '--notes',
            'Confirmed settled via provider dashboard',
            '--idempotency-key',
            'b2-cli-http-rec-2',
            '--json',
          ],
          { pool, bus },
        );
        expect(cliRecHttp.exitCode).toBe(0);
        const rec2Data = cliRecHttp.data as Record<string, unknown>;
        expect(rec2Data).toMatchObject({
          dispatchAttemptId: attempt2.dispatchAttemptId,
          attemptStatus: 'EFFECT_CONFIRMED',
          intentStatus: 'SUCCEEDED',
          evidenceRef: 'bank-ledger:tx-9002',
          reconcilerPrincipalId: reconcilerA.result.principalId,
        });
        expect(typeof rec2Data['externalEffectId']).toBe('string');

        // Confirm immutable opc.reconciliation + opc.external_effect rows exist in PG16
        const rec2Db = (
          await pool.query<{
            readonly id: string;
            readonly external_effect_id: string | null;
            readonly resolved_attempt_status: string;
            readonly resolved_intent_status: string;
          }>(
            `SELECT id, external_effect_id, resolved_attempt_status, resolved_intent_status
             FROM opc.reconciliation
             WHERE company_id = $1 AND dispatch_attempt_id = $2`,
            [companyA.companyId, attempt2.dispatchAttemptId],
          )
        ).rows[0]!;
        expect(rec2Db.id).toBe(rec2Data['reconciliationId']);
        expect(rec2Db.external_effect_id).toBe(rec2Data['externalEffectId']);
        expect(rec2Db.resolved_attempt_status).toBe('EFFECT_CONFIRMED');
        expect(rec2Db.resolved_intent_status).toBe('SUCCEEDED');

        const effect2Db = (
          await pool.query<{
            readonly id: string;
            readonly provider_account: string;
            readonly receipt_key: string;
            readonly effect_status: string;
          }>(
            `SELECT id, provider_account, receipt_key, effect_status
             FROM opc.external_effect
             WHERE company_id = $1 AND id = $2`,
            [companyA.companyId, rec2Data['externalEffectId']],
          )
        ).rows[0]!;
        expect(effect2Db).toEqual({
          id: rec2Data['externalEffectId'],
          provider_account: 'stripe-acct-alpha',
          receipt_key: 'rcpt-9002',
          effect_status: 'EFFECT_CONFIRMED',
        });

        // Verify immutability trigger on opc.reconciliation and opc.external_effect
        await expect(
          pool.query(`DELETE FROM opc.reconciliation WHERE id = $1`, [rec2Db.id]),
        ).rejects.toThrow();
        await expect(
          pool.query(`DELETE FROM opc.external_effect WHERE id = $1`, [effect2Db.id]),
        ).rejects.toThrow();

        // (e) Attempt 3: CLI direct DB mode (no --server-url) list-reconcilable + reconcile NO_EFFECT with --no-release-reservation
        const cliListDirect = await runCli(
          [
            'action',
            'list-reconcilable',
            '--token',
            reconcilerAToken,
            '--status',
            'HANDOFF_MARKED',
            '--json',
          ],
          { pool, bus },
        );
        expect(cliListDirect.exitCode).toBe(0);
        const directAttempts = (
          cliListDirect.data as { attempts: Array<{ dispatchAttemptId: string }> }
        ).attempts;
        expect(directAttempts.map((a) => a.dispatchAttemptId)).toEqual([
          attempt3.dispatchAttemptId,
        ]);

        const cliRecDirect = await runCli(
          [
            'action',
            'reconcile',
            '--token',
            reconcilerAToken,
            '--attempt-id',
            attempt3.dispatchAttemptId,
            '--status',
            'NO_EFFECT',
            '--evidence-ref',
            'direct-cli:no-provider-hit',
            '--no-release-reservation',
            '--idempotency-key',
            'b2-cli-direct-rec-3',
            '--json',
          ],
          { pool, bus },
        );
        expect(cliRecDirect.exitCode).toBe(0);
        expect(cliRecDirect.data).toMatchObject({
          dispatchAttemptId: attempt3.dispatchAttemptId,
          attemptStatus: 'NO_EFFECT',
          intentStatus: 'FAILED',
          reservationStatus: 'HELD',
        });

        // (f) Attempt 4: HTTP alias route POST /api/actions/:dispatchAttemptId/reconcile
        const aliasRecRes = await app.inject({
          method: 'POST',
          url: `/api/actions/${attempt4.dispatchAttemptId}/reconcile`,
          headers: { authorization: `Bearer ${reconcilerAToken}` },
          payload: {
            resolvedAttemptStatus: 'EFFECT_CONFIRMED',
            evidenceRef: 'alias-route:receipt-4',
            providerAccount: 'stripe-acct-alpha',
            receiptKey: 'rcpt-9004',
            idempotencyKey: 'b2-alias-rec-4',
          },
        });
        expect(aliasRecRes.statusCode).toBe(200);
        expect(aliasRecRes.json()).toMatchObject({
          dispatchAttemptId: attempt4.dispatchAttemptId,
          attemptStatus: 'EFFECT_CONFIRMED',
          intentStatus: 'SUCCEEDED',
        });

        // Confirm zero reconcilable attempts remain and ZERO new dispatch attempts were triggered!
        const finalListRes = await app.inject({
          method: 'GET',
          url: '/api/actions/reconcilable',
          headers: { authorization: `Bearer ${reconcilerAToken}` },
        });
        expect(finalListRes.statusCode).toBe(200);
        expect((finalListRes.json() as { attempts: unknown[] }).attempts).toEqual([]);

        const attemptCountAfter = Number.parseInt(
          (
            await pool.query<{ readonly cnt: string }>(
              `SELECT COUNT(*)::text AS cnt FROM opc.dispatch_attempt WHERE company_id = $1`,
              [companyA.companyId],
            )
          ).rows[0]!.cnt,
          10,
        );
        expect(attemptCountAfter).toBe(attemptCountBefore);

        // Sanity check envelope reflects released reservation1 (100_000n freed back)
        const envAfter = await getEnvelope(bus, {
          companyId: companyA.companyId,
          actorPrincipalId: companyA.founderPrincipalId,
          envelopeId: envelope.result.envelopeId,
        });
        // Total reserved = 100k + 200k + 150k + 50k = 500k; 100k released => 400k held+risk, 4_600_000 free
        expect(envAfter.result.freeMicroUsd).toBe('4600000');
      } finally {
        await app.close();
      }
    });
  });

  it('7) enforces F-001 startup OPC_MCP_SERVERS_JSON tenant verification and F-002 single-tenant trustedRawStdioCompanyId boundary in POST /api/mcp/servers', async () => {
    await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
      const tempDir = await mkdtemp(join(tmpdir(), 'opc-batch2-f001-f002-'));
      const bus = new CommandBus(pool);
      const mcpGateway = new ManagedMcpGateway();
      const externalMcpManager = new ExternalMcpManager({ mcpGateway });
      const mockHttpMcp = await startMockHttpMcpServer('remote_search');
      const app = createOpcServer({
        pool,
        bus,
        mcpGateway,
        externalMcpManager,
      });

      let trustedStdioApp: ReturnType<typeof createOpcServer> | undefined;

      try {
        await app.ready();

        const companyA = await bootstrapCompany(pool, {
          companyName: 'F001 F002 Alpha',
          capMicroUsd: microUsd(10_000_000n),
          quotaPolicy: DEFAULT_QUOTA,
          idempotencyKey: 'b2-f001-boot-a',
        });
        const companyB = await bootstrapCompany(pool, {
          companyName: 'F001 F002 Beta',
          capMicroUsd: microUsd(10_000_000n),
          quotaPolicy: DEFAULT_QUOTA,
          idempotencyKey: 'b2-f001-boot-b',
        });

        // F-002: createProductionServerDepsFromEnv returns trustedRawStdioCompanyId === undefined
        // by default, when OPC_ALLOW_TENANT_RAW_STDIO_MCP='1' WITHOUT OPC_RAW_STDIO_TRUSTED_COMPANY_ID,
        // and when OPC_RAW_STDIO_TRUSTED_COMPANY_ID is not a valid UUID!
        const defaultEnvDeps = createProductionServerDepsFromEnv(
          { OPC_DISABLE_DOCKER: '1', OPC_DISABLE_BACKGROUND_WORKERS: '1' },
          { pool, bus, cwd: tempDir },
        );
        expect(defaultEnvDeps.trustedRawStdioCompanyId).toBeUndefined();

        const flagOnlyEnvDeps = createProductionServerDepsFromEnv(
          {
            OPC_DISABLE_DOCKER: '1',
            OPC_DISABLE_BACKGROUND_WORKERS: '1',
            OPC_ALLOW_TENANT_RAW_STDIO_MCP: '1',
          },
          { pool, bus, cwd: tempDir },
        );
        expect(flagOnlyEnvDeps.trustedRawStdioCompanyId).toBeUndefined();

        const invalidUuidEnvDeps = createProductionServerDepsFromEnv(
          {
            OPC_DISABLE_DOCKER: '1',
            OPC_DISABLE_BACKGROUND_WORKERS: '1',
            OPC_ALLOW_TENANT_RAW_STDIO_MCP: '1',
            OPC_RAW_STDIO_TRUSTED_COMPANY_ID: 'not-a-valid-uuid',
          },
          { pool, bus, cwd: tempDir },
        );
        expect(invalidUuidEnvDeps.trustedRawStdioCompanyId).toBeUndefined();

        // F-002: When BOTH OPC_ALLOW_TENANT_RAW_STDIO_MCP='1' AND a valid UUID
        // OPC_RAW_STDIO_TRUSTED_COMPANY_ID=<companyA> are set, trustedRawStdioCompanyId === companyA.
        const trustedCompanyEnvDeps = createProductionServerDepsFromEnv(
          {
            OPC_DISABLE_DOCKER: '1',
            OPC_DISABLE_BACKGROUND_WORKERS: '1',
            OPC_ALLOW_TENANT_RAW_STDIO_MCP: '1',
            OPC_RAW_STDIO_TRUSTED_COMPANY_ID: companyA.companyId.toUpperCase(),
          },
          { pool, bus, cwd: tempDir },
        );
        expect(trustedCompanyEnvDeps.trustedRawStdioCompanyId).toBe(companyA.companyId);

        // F-002: Default createOpcServer (no trustedRawStdioCompanyId) rejects raw transport: 'stdio' with 403 FORBIDDEN
        const rawStdioRes = await app.inject({
          method: 'POST',
          url: '/api/mcp/servers',
          headers: { authorization: `Bearer ${companyA.founderToken!}` },
          payload: {
            transport: 'stdio',
            serverId: 'denied-raw-stdio',
            command: process.execPath,
            args: ['-e', 'process.exit(0)'],
          },
        });
        expect(rawStdioRes.statusCode).toBe(403);
        expect(rawStdioRes.json()).toMatchObject({
          error: { code: 'FORBIDDEN' },
        });

        // F-002: Server constructed with trustedRawStdioCompanyId: companyA allows ONLY companyA on raw
        // transport: 'stdio', rejects companyB with 403 FORBIDDEN, and permits transport: 'http' for both!
        const mockStdioScriptPath = join(tempDir, 'mock-stdio-mcp.cjs');
        await writeFile(mockStdioScriptPath, INLINE_MOCK_STDIO_MCP_SCRIPT, 'utf8');

        const trustedStdioGateway = new ManagedMcpGateway();
        const trustedStdioExternalManager = new ExternalMcpManager({
          mcpGateway: trustedStdioGateway,
        });
        trustedStdioApp = createOpcServer({
          pool,
          bus,
          mcpGateway: trustedStdioGateway,
          externalMcpManager: trustedStdioExternalManager,
          trustedRawStdioCompanyId: companyA.companyId,
        });
        await trustedStdioApp.ready();

        const trustedStdioAllowA = await trustedStdioApp.inject({
          method: 'POST',
          url: '/api/mcp/servers',
          headers: { authorization: `Bearer ${companyA.founderToken!}` },
          payload: {
            transport: 'stdio',
            serverId: 'trusted-stdio-a',
            command: process.execPath,
            args: [mockStdioScriptPath],
          },
        });
        expect(trustedStdioAllowA.statusCode).toBe(201);
        expect(trustedStdioAllowA.json()).toMatchObject({
          server: {
            serverId: 'trusted-stdio-a',
            transport: 'stdio',
            status: 'connected',
            toolCount: 1,
          },
        });
        expect(
          trustedStdioGateway.hasScopedCompanyTool(
            companyA.companyId,
            'mcp.trusted-stdio-a.stdio_ping',
          ),
        ).toBe(true);
        expect(
          trustedStdioGateway.hasScopedCompanyTool(
            companyB.companyId,
            'mcp.trusted-stdio-a.stdio_ping',
          ),
        ).toBe(false);

        const trustedStdioDenyB = await trustedStdioApp.inject({
          method: 'POST',
          url: '/api/mcp/servers',
          headers: { authorization: `Bearer ${companyB.founderToken!}` },
          payload: {
            transport: 'stdio',
            serverId: 'denied-stdio-b',
            command: process.execPath,
            args: [mockStdioScriptPath],
          },
        });
        expect(trustedStdioDenyB.statusCode).toBe(403);
        expect(trustedStdioDenyB.json()).toMatchObject({
          error: { code: 'FORBIDDEN' },
        });

        const trustedHttpAllowA = await trustedStdioApp.inject({
          method: 'POST',
          url: '/api/mcp/servers',
          headers: { authorization: `Bearer ${companyA.founderToken!}` },
          payload: {
            transport: 'http',
            serverId: 'trusted-http-a',
            url: mockHttpMcp.url,
          },
        });
        expect(trustedHttpAllowA.statusCode).toBe(201);

        const trustedHttpAllowB = await trustedStdioApp.inject({
          method: 'POST',
          url: '/api/mcp/servers',
          headers: { authorization: `Bearer ${companyB.founderToken!}` },
          payload: {
            transport: 'http',
            serverId: 'trusted-http-b',
            url: mockHttpMcp.url,
          },
        });
        expect(trustedHttpAllowB.statusCode).toBe(201);

        // F-002: transport: 'http' remains permitted and strictly tenant-scoped on default server
        const httpConnectRes = await app.inject({
          method: 'POST',
          url: '/api/mcp/servers',
          headers: { authorization: `Bearer ${companyA.founderToken!}` },
          payload: {
            transport: 'http',
            serverId: 'http-ok',
            url: mockHttpMcp.url,
          },
        });
        expect(httpConnectRes.statusCode).toBe(201);
        expect(httpConnectRes.json()).toMatchObject({
          server: { serverId: 'http-ok', status: 'connected', toolCount: 1 },
        });

        // F-001: Startup OPC_MCP_SERVERS_JSON skips missing/malformed/non-existent companyId,
        // and connects ONLY valid existing opc.company entries scoped to canonicalCompanyId.
        const stderrLines: string[] = [];
        const stdoutLines: string[] = [];
        const nonExistentCompanyId = randomUUID();
        const startupResult = await connectStartupExternalMcpServersFromJson({
          pool,
          externalMcpManager,
          rawMcpServersJson: JSON.stringify([
            { serverId: 'startup-unscoped', transport: 'http', url: mockHttpMcp.url },
            {
              serverId: 'startup-malformed',
              companyId: 'not-a-valid-uuid',
              transport: 'http',
              url: mockHttpMcp.url,
            },
            {
              serverId: 'startup-ghost',
              companyId: nonExistentCompanyId,
              transport: 'http',
              url: mockHttpMcp.url,
            },
            {
              serverId: 'startup-valid-a',
              companyId: companyA.companyId.toUpperCase(),
              transport: 'http',
              url: mockHttpMcp.url,
            },
          ]),
          writeStderr: (chunk) => stderrLines.push(chunk),
          writeStdout: (chunk) => stdoutLines.push(chunk),
        });

        expect(startupResult.skipped.map((s) => s.serverId)).toEqual([
          'startup-unscoped',
          'startup-malformed',
          'startup-ghost',
        ]);
        expect(startupResult.connected).toEqual([
          {
            serverId: 'startup-valid-a',
            companyId: companyA.companyId,
            toolCount: 1,
          },
        ]);
        expect(stderrLines.join('')).toContain('startup-unscoped');
        expect(stderrLines.join('')).toContain('startup-malformed');
        expect(stderrLines.join('')).toContain('startup-ghost');

        // Defense-in-depth (F-001): even if an unscoped external server were connected directly
        // via ExternalMcpManager without companyId, its tools are tenantVisible: false and NEVER
        // leak into any tenant's GET /api/mcp/tools or listToolsForCompany.
        await externalMcpManager.connectServer({
          serverId: 'direct-unscoped',
          transport: 'http',
          url: mockHttpMcp.url,
        });

        const toolsA = await app.inject({
          method: 'GET',
          url: '/api/mcp/tools',
          headers: { authorization: `Bearer ${companyA.founderToken!}` },
        });
        expect(toolsA.statusCode).toBe(200);
        const toolNamesA = (toolsA.json() as { tools: Array<{ name: string }> }).tools.map(
          (t) => t.name,
        );
        expect(toolNamesA).toContain('mcp.http-ok.remote_search');
        expect(toolNamesA).toContain('mcp.startup-valid-a.remote_search');
        expect(toolNamesA).not.toContain('mcp.startup-unscoped.remote_search');
        expect(toolNamesA).not.toContain('mcp.startup-malformed.remote_search');
        expect(toolNamesA).not.toContain('mcp.startup-ghost.remote_search');
        expect(toolNamesA).not.toContain('mcp.direct-unscoped.remote_search');

        const toolsB = await app.inject({
          method: 'GET',
          url: '/api/mcp/tools',
          headers: { authorization: `Bearer ${companyB.founderToken!}` },
        });
        expect(toolsB.statusCode).toBe(200);
        const toolNamesB = (toolsB.json() as { tools: Array<{ name: string }> }).tools.map(
          (t) => t.name,
        );
        expect(toolNamesB).not.toContain('mcp.http-ok.remote_search');
        expect(toolNamesB).not.toContain('mcp.startup-valid-a.remote_search');
        expect(toolNamesB).not.toContain('mcp.startup-unscoped.remote_search');
        expect(toolNamesB).not.toContain('mcp.direct-unscoped.remote_search');
      } finally {
        if (trustedStdioApp !== undefined) {
          await trustedStdioApp.close();
        }
        await app.close();
        await mockHttpMcp.close();
        await rm(tempDir, { recursive: true, force: true });
      }
    });
  });

  it('8) enforces F-003 alias eviction on version replacement, transition to QUARANTINED, corrupt/unverified replacement, and alias collision guard with ownership-scoped removal', async () => {
    await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
      const tempArtifactDir = await mkdtemp(join(tmpdir(), 'opc-batch2-f003-'));
      const bus = new CommandBus(pool);
      const artifactStore = new LocalArtifactStore(tempArtifactDir);
      const sandboxRunner = createDeterministicToolSandboxRunner();
      const mcpGateway = new ManagedMcpGateway();
      const externalMcpManager = new ExternalMcpManager({ mcpGateway });
      const mockHttpMcp = await startMockHttpMcpServer('remote_ping');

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
          companyName: 'F003 Alias Eviction Corp',
          capMicroUsd: microUsd(10_000_000n),
          quotaPolicy: DEFAULT_QUOTA,
          idempotencyKey: 'b2-f003-boot',
        });
        const tokenA = companyA.founderToken!;

        // 1. Publish v1 with toolName 'alias.v1'
        const v1 = await registerEvaluateAndPublishToolViaHttp({
          app,
          bus,
          artifactStore,
          companyId: companyA.companyId,
          founderPrincipalId: companyA.founderPrincipalId,
          founderToken: tokenA,
          slug: 'custom.alias_lifecycle',
          toolName: 'alias.v1',
          description: 'Alias tool v1',
          marker: 'ALIAS-V1',
          idPrefix: 'f003-v1',
        });
        expect(mcpGateway.hasScopedCompanyTool(companyA.companyId, 'alias.v1')).toBe(true);
        const callV1 = await mcpGateway.callToolForCompany(companyA.companyId, {
          callId: 'call-alias-v1',
          toolName: 'alias.v1',
          arguments: { input: { step: 1 } },
        });
        expect(callV1.output).toMatchObject({ ok: true, marker: 'ALIAS-V1' });

        // 2. Publish v2 under the SAME capability slug with toolName 'alias.v2'
        const v2 = await registerEvaluateAndPublishToolViaHttp({
          app,
          bus,
          artifactStore,
          companyId: companyA.companyId,
          founderPrincipalId: companyA.founderPrincipalId,
          founderToken: tokenA,
          producerPrincipalId: v1.producerPrincipalId,
          reviewerPrincipalId: v1.reviewerPrincipalId,
          slug: 'custom.alias_lifecycle',
          toolName: 'alias.v2',
          description: 'Alias tool v2',
          marker: 'ALIAS-V2',
          idPrefix: 'f003-v2',
        });
        expect(v2.capabilityId).toBe(v1.capabilityId);

        // 'alias.v1' MUST be evicted & uncallable; 'alias.v2' MUST be active & callable
        expect(mcpGateway.hasScopedCompanyTool(companyA.companyId, 'alias.v1')).toBe(false);
        expect(mcpGateway.hasScopedCompanyTool(companyA.companyId, 'alias.v2')).toBe(true);
        await expectOpcErrorCode(
          mcpGateway.callToolForCompany(companyA.companyId, {
            callId: 'call-alias-v1-stale',
            toolName: 'alias.v1',
            arguments: { input: { step: 2 } },
          }),
          'NOT_FOUND_OR_FORBIDDEN',
        );
        const callV2 = await mcpGateway.callToolForCompany(companyA.companyId, {
          callId: 'call-alias-v2',
          toolName: 'alias.v2',
          arguments: { input: { step: 2 } },
        });
        expect(callV2.output).toMatchObject({ ok: true, marker: 'ALIAS-V2' });

        // 3. Transition v2 to QUARANTINED via POST /api/capabilities/versions/:versionId/transition
        const transitionRes = await app.inject({
          method: 'POST',
          url: `/api/capabilities/versions/${v2.versionId}/transition`,
          headers: { authorization: `Bearer ${tokenA}` },
          payload: {
            targetStatus: 'QUARANTINED',
            reason: 'Quarantine active version via transition route',
            idempotencyKey: 'f003-transition-v2-q',
          },
        });
        expect(transitionRes.statusCode).toBe(200);
        expect(mcpGateway.hasScopedCompanyTool(companyA.companyId, 'alias.v2')).toBe(false);
        await expectOpcErrorCode(
          mcpGateway.callToolForCompany(companyA.companyId, {
            callId: 'call-alias-v2-after-q',
            toolName: 'alias.v2',
            arguments: { input: { step: 3 } },
          }),
          'NOT_FOUND_OR_FORBIDDEN',
        );

        // 4. Publish corrupt/unverified v3 replacing an active v1 -> MUST ALSO evict v1!
        const activeCap = await registerEvaluateAndPublishToolViaHttp({
          app,
          bus,
          artifactStore,
          companyId: companyA.companyId,
          founderPrincipalId: companyA.founderPrincipalId,
          founderToken: tokenA,
          slug: 'custom.corrupt_replacement',
          toolName: 'alias.clean_v1',
          description: 'Clean v1 before corrupt replacement',
          marker: 'CLEAN-V1',
          idPrefix: 'f003-clean-v1',
        });
        expect(mcpGateway.hasScopedCompanyTool(companyA.companyId, 'alias.clean_v1')).toBe(true);

        // Write an unverified script blob (NO R&D change_proposal provenance!)
        const unverifiedReceipt = await artifactStore.writeContent({
          companyId: companyA.companyId,
          logicalId: 'tools/unverified-v3.py',
          bytes: '# MARKER=UNVERIFIED-V3\nprint("bad")\n',
        });
        const regV3 = await registerCapabilityVersion(bus, {
          companyId: companyA.companyId,
          actorPrincipalId: activeCap.producerPrincipalId,
          idempotencyKey: 'f003-v3-reg',
          slug: 'custom.corrupt_replacement',
          kind: 'Tool',
          description: 'Unverified corrupt v3 replacement',
          artifactRef: unverifiedReceipt.storageRef,
          contentHash: unverifiedReceipt.contentHash,
          spec: {
            toolName: 'alias.corrupt_v3',
            scriptStorageRef: unverifiedReceipt.storageRef,
            scriptContentHash: unverifiedReceipt.contentHash,
          },
          worstCaseCostMicroUsd: microUsd(100n),
        });
        expect(regV3.result.capability.capabilityId).toBe(activeCap.capabilityId);

        await recordCapabilityEvaluation(bus, {
          companyId: companyA.companyId,
          actorPrincipalId: activeCap.reviewerPrincipalId,
          idempotencyKey: 'f003-v3-eval',
          capabilityVersionId: regV3.result.version.versionId,
          datasetRef: 'holdout:f003-v3',
          datasetHash: sha256Hex('ds:f003-v3'),
          rubricHash: sha256Hex('rubric:f003-v3'),
          verdict: 'PASS',
          profileMetrics: { sampleSize: 5, observedPasses: 5, unknownCount: 0 },
        });

        const pubV3Res = await app.inject({
          method: 'POST',
          url: `/api/capabilities/${activeCap.capabilityId}/publish`,
          headers: { authorization: `Bearer ${tokenA}` },
          payload: {
            capabilityVersionId: regV3.result.version.versionId,
            targetStatus: 'ACTIVE',
            reason: 'Replace clean v1 with unverified v3',
            idempotencyKey: 'f003-v3-pub',
          },
        });
        expect(pubV3Res.statusCode).toBe(200);

        // Neither corrupt v3 NOR superseded clean v1 may remain mounted or callable!
        expect(mcpGateway.hasScopedCompanyTool(companyA.companyId, 'alias.corrupt_v3')).toBe(false);
        expect(mcpGateway.hasScopedCompanyTool(companyA.companyId, 'alias.clean_v1')).toBe(false);
        await expectOpcErrorCode(
          mcpGateway.callToolForCompany(companyA.companyId, {
            callId: 'call-clean-v1-after-corrupt-v3',
            toolName: 'alias.clean_v1',
            arguments: { input: {} },
          }),
          'NOT_FOUND_OR_FORBIDDEN',
        );

        // 5. F-003 Alias collision guard & ownership-scoped removal (Capability A vs Capability B)
        const ownerCapA = await registerEvaluateAndPublishToolViaHttp({
          app,
          bus,
          artifactStore,
          companyId: companyA.companyId,
          founderPrincipalId: companyA.founderPrincipalId,
          founderToken: tokenA,
          producerPrincipalId: v1.producerPrincipalId,
          reviewerPrincipalId: v1.reviewerPrincipalId,
          slug: 'custom.shared_alias_owner_a',
          toolName: 'shared.alias',
          description: 'Capability A owning shared.alias',
          marker: 'OWNER-CAP-A',
          idPrefix: 'f003-owner-a',
        });
        expect(mcpGateway.hasScopedCompanyTool(companyA.companyId, 'shared.alias')).toBe(true);
        const ownerTokenA = mcpGateway.getCompanyToolBindingToken(
          companyA.companyId,
          'shared.alias',
        );
        expect(ownerTokenA).toBeTypeOf('string');
        const callOwnerBefore = await mcpGateway.callToolForCompany(companyA.companyId, {
          callId: 'call-shared-owner-before',
          toolName: 'shared.alias',
          arguments: { input: { who: 'owner' } },
        });
        expect(callOwnerBefore.output).toMatchObject({ ok: true, marker: 'OWNER-CAP-A' });

        // Publish Capability B targeting the EXACT SAME toolName 'shared.alias' -> MUST refuse overwrite!
        const colliderCapB = await registerEvaluateAndPublishToolViaHttp({
          app,
          bus,
          artifactStore,
          companyId: companyA.companyId,
          founderPrincipalId: companyA.founderPrincipalId,
          founderToken: tokenA,
          producerPrincipalId: v1.producerPrincipalId,
          reviewerPrincipalId: v1.reviewerPrincipalId,
          slug: 'custom.shared_alias_collider_b',
          toolName: 'shared.alias',
          description: 'Capability B colliding on shared.alias',
          marker: 'COLLIDER-CAP-B',
          idPrefix: 'f003-collider-b',
        });
        expect(colliderCapB.capabilityId).not.toBe(ownerCapA.capabilityId);
        expect(mcpGateway.getCompanyToolBindingToken(companyA.companyId, 'shared.alias')).toBe(
          ownerTokenA,
        );
        const callOwnerAfterCollide = await mcpGateway.callToolForCompany(companyA.companyId, {
          callId: 'call-shared-owner-after-collide',
          toolName: 'shared.alias',
          arguments: { input: { intact: true } },
        });
        expect(callOwnerAfterCollide.output).toMatchObject({ ok: true, marker: 'OWNER-CAP-A' });

        // Quarantining Capability B MUST NOT delete Capability A's 'shared.alias' binding!
        const quarantineColliderB = await app.inject({
          method: 'POST',
          url: `/api/capabilities/${colliderCapB.capabilityId}/quarantine`,
          headers: { authorization: `Bearer ${tokenA}` },
          payload: {
            action: 'QUARANTINE',
            reason: 'Quarantine colliding Capability B without disturbing Capability A',
            idempotencyKey: 'f003-q-collider-b',
          },
        });
        expect(quarantineColliderB.statusCode).toBe(200);
        expect(mcpGateway.hasScopedCompanyTool(companyA.companyId, 'shared.alias')).toBe(true);
        expect(mcpGateway.getCompanyToolBindingToken(companyA.companyId, 'shared.alias')).toBe(
          ownerTokenA,
        );
        const callOwnerAfterQuarantineB = await mcpGateway.callToolForCompany(companyA.companyId, {
          callId: 'call-shared-owner-after-q-b',
          toolName: 'shared.alias',
          arguments: { input: { survivedQuarantineB: true } },
        });
        expect(callOwnerAfterQuarantineB.output).toMatchObject({
          ok: true,
          marker: 'OWNER-CAP-A',
          input: { survivedQuarantineB: true },
        });

        // 6. F-003 Alias collision guard & ownership-scoped removal (External MCP vs Capability C)
        const connectExt = await app.inject({
          method: 'POST',
          url: '/api/mcp/servers',
          headers: { authorization: `Bearer ${tokenA}` },
          payload: {
            transport: 'http',
            serverId: 'ext-guard',
            url: mockHttpMcp.url,
          },
        });
        expect(connectExt.statusCode).toBe(201);
        const extToolName = 'mcp.ext-guard.remote_ping';
        expect(mcpGateway.hasScopedCompanyTool(companyA.companyId, extToolName)).toBe(true);
        const callExtBefore = await mcpGateway.callToolForCompany(companyA.companyId, {
          callId: 'call-ext-before-collide',
          toolName: extToolName,
          arguments: { query: 'ping' },
        });
        expect(callExtBefore.output).toMatchObject({ text: 'ok:remote_ping', isError: false });

        // Publish Capability C claiming the external MCP server's toolName -> MUST refuse overwrite!
        const colliderExtCap = await registerEvaluateAndPublishToolViaHttp({
          app,
          bus,
          artifactStore,
          companyId: companyA.companyId,
          founderPrincipalId: companyA.founderPrincipalId,
          founderToken: tokenA,
          producerPrincipalId: v1.producerPrincipalId,
          reviewerPrincipalId: v1.reviewerPrincipalId,
          slug: 'custom.ext_alias_collider',
          toolName: extToolName,
          description: 'Capability C colliding on external MCP tool name',
          marker: 'HIJACK-EXT-MCP',
          idPrefix: 'f003-collider-ext',
        });
        const callExtAfterCollide = await mcpGateway.callToolForCompany(companyA.companyId, {
          callId: 'call-ext-after-collide',
          toolName: extToolName,
          arguments: { query: 'still-ext' },
        });
        expect(callExtAfterCollide.output).toMatchObject({ text: 'ok:remote_ping', isError: false });

        // Quarantining Capability C MUST NOT delete the external MCP server's binding!
        const quarantineColliderExt = await app.inject({
          method: 'POST',
          url: `/api/capabilities/${colliderExtCap.capabilityId}/quarantine`,
          headers: { authorization: `Bearer ${tokenA}` },
          payload: {
            action: 'QUARANTINE',
            reason: 'Quarantine colliding Capability C without deleting external MCP binding',
            idempotencyKey: 'f003-q-collider-ext',
          },
        });
        expect(quarantineColliderExt.statusCode).toBe(200);
        expect(mcpGateway.hasScopedCompanyTool(companyA.companyId, extToolName)).toBe(true);
        const callExtAfterQuarantine = await mcpGateway.callToolForCompany(companyA.companyId, {
          callId: 'call-ext-after-q-c',
          toolName: extToolName,
          arguments: { query: 'survived-q-c' },
        });
        expect(callExtAfterQuarantine.output).toMatchObject({
          text: 'ok:remote_ping',
          isError: false,
        });
      } finally {
        await app.close();
        await mockHttpMcp.close();
        await rm(tempArtifactDir, { recursive: true, force: true });
      }
    });
  });

  it('9) enforces F-004 concurrent quarantine CAS fence (no resurrection), invocation-time live DB head guard, and invocation-time readVerified quarantine race', async () => {
    await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
      const tempArtifactDir = await mkdtemp(join(tmpdir(), 'opc-batch2-f004-'));
      const bus = new CommandBus(pool);
      const artifactStore = new LocalArtifactStore(tempArtifactDir);
      const baseRunner = createDeterministicToolSandboxRunner();
      let sandboxRunCount = 0;
      const countingSandboxRunner: SandboxRunnerPort = {
        async run(req) {
          sandboxRunCount += 1;
          return await baseRunner.run(req);
        },
      };
      const mcpGateway = new ManagedMcpGateway();

      try {
        const companyA = await bootstrapCompany(pool, {
          companyName: 'F004 Race Fence Corp',
          capMicroUsd: microUsd(10_000_000n),
          quotaPolicy: DEFAULT_QUOTA,
          idempotencyKey: 'b2-f004-boot',
        });

        const producer = await createPrincipal(bus, {
          companyId: companyA.companyId,
          actorPrincipalId: companyA.founderPrincipalId,
          idempotencyKey: 'f004-producer',
          kind: 'agent',
          agentLifecycle: 'ACTIVE',
          name: 'F004-Producer',
          permissions: ['step.claim', 'step.result.submit', 'org.request.route', 'view.query'],
        });
        const reviewer = await createPrincipal(bus, {
          companyId: companyA.companyId,
          actorPrincipalId: companyA.founderPrincipalId,
          idempotencyKey: 'f004-reviewer',
          kind: 'human',
          name: 'F004-Reviewer',
          permissions: ['step.verify', 'view.query'],
        });

        // Part A: Concurrent quarantine race while artifactStore.readVerified is paused during sync
        const raceCap = await buildRdProvenToolCapability({
          bus,
          artifactStore,
          companyId: companyA.companyId,
          founderPrincipalId: companyA.founderPrincipalId,
          producerPrincipalId: producer.result.principalId,
          reviewerPrincipalId: reviewer.result.principalId,
          slug: 'custom.race_tool',
          toolName: 'custom.race_tool',
          description: 'Race tool',
          marker: 'RACE-TOOL',
          idPrefix: 'f004-race',
        });
        await publishCapability(bus, {
          companyId: companyA.companyId,
          actorPrincipalId: companyA.founderPrincipalId,
          idempotencyKey: 'f004-race-pub',
          capabilityId: raceCap.capabilityId,
          capabilityVersionId: raceCap.versionId,
          targetStatus: 'ACTIVE',
        });

        let signalReadEntered!: () => void;
        const readEntered = new Promise<void>((resolveEnter) => {
          signalReadEntered = resolveEnter;
        });
        let releaseRead!: () => void;
        const readGate = new Promise<void>((resolveGate) => {
          releaseRead = resolveGate;
        });

        const interceptedStore = Object.create(artifactStore) as LocalArtifactStore;
        interceptedStore.readVerified = async (storageRef: string, expectedHash: string) => {
          const bytes = await artifactStore.readVerified(storageRef, expectedHash);
          signalReadEntered();
          await readGate;
          return bytes;
        };

        const syncPromise = syncPublishedToolCapabilityToGateway({
          pool,
          companyId: companyA.companyId,
          capabilityId: raceCap.capabilityId,
          capabilityVersionId: raceCap.versionId,
          mcpGateway,
          artifactStore: interceptedStore,
          sandboxRunner: countingSandboxRunner,
        });

        // Wait until readVerified has started and is paused
        await readEntered;

        // Commit quarantine while readVerified is in flight!
        await quarantineOrRevokeCapability(bus, {
          companyId: companyA.companyId,
          actorPrincipalId: companyA.founderPrincipalId,
          idempotencyKey: 'f004-race-quarantine',
          capabilityId: raceCap.capabilityId,
          action: 'QUARANTINE',
          reason: 'Quarantined mid-sync before readVerified resolved',
        });

        // Resume readVerified and let sync finish
        releaseRead();
        const syncResult = await syncPromise;

        expect(syncResult.registeredToolName).toBeNull();
        expect(mcpGateway.hasScopedCompanyTool(companyA.companyId, 'custom.race_tool')).toBe(false);
        await expectOpcErrorCode(
          mcpGateway.callToolForCompany(companyA.companyId, {
            callId: 'call-race-post-quarantine',
            toolName: 'custom.race_tool',
            arguments: { input: {} },
          }),
          'NOT_FOUND_OR_FORBIDDEN',
        );

        // Part B: Invocation-time live DB head guard on out-of-band PG quarantine
        const oobCap = await buildRdProvenToolCapability({
          bus,
          artifactStore,
          companyId: companyA.companyId,
          founderPrincipalId: companyA.founderPrincipalId,
          producerPrincipalId: producer.result.principalId,
          reviewerPrincipalId: reviewer.result.principalId,
          slug: 'custom.oob_tool',
          toolName: 'custom.oob_tool',
          description: 'Out-of-band quarantine test tool',
          marker: 'OOB-TOOL',
          idPrefix: 'f004-oob',
        });
        await publishCapability(bus, {
          companyId: companyA.companyId,
          actorPrincipalId: companyA.founderPrincipalId,
          idempotencyKey: 'f004-oob-pub',
          capabilityId: oobCap.capabilityId,
          capabilityVersionId: oobCap.versionId,
          targetStatus: 'ACTIVE',
        });

        // Also mount a bystander active tool in the same company to confirm surgical eviction
        const bystanderCap = await buildRdProvenToolCapability({
          bus,
          artifactStore,
          companyId: companyA.companyId,
          founderPrincipalId: companyA.founderPrincipalId,
          producerPrincipalId: producer.result.principalId,
          reviewerPrincipalId: reviewer.result.principalId,
          slug: 'custom.bystander_tool',
          toolName: 'custom.bystander_tool',
          description: 'Bystander tool',
          marker: 'BYSTANDER',
          idPrefix: 'f004-bystander',
        });
        await publishCapability(bus, {
          companyId: companyA.companyId,
          actorPrincipalId: companyA.founderPrincipalId,
          idempotencyKey: 'f004-bystander-pub',
          capabilityId: bystanderCap.capabilityId,
          capabilityVersionId: bystanderCap.versionId,
          targetStatus: 'ACTIVE',
        });

        await reconcileCapabilityHeadToGateway({
          pool,
          companyId: companyA.companyId,
          capabilityId: oobCap.capabilityId,
          mcpGateway,
          artifactStore,
          sandboxRunner: countingSandboxRunner,
        });
        await reconcileCapabilityHeadToGateway({
          pool,
          companyId: companyA.companyId,
          capabilityId: bystanderCap.capabilityId,
          mcpGateway,
          artifactStore,
          sandboxRunner: countingSandboxRunner,
        });

        // Positive call before out-of-band quarantine
        const initialCall = await mcpGateway.callToolForCompany(companyA.companyId, {
          callId: 'call-oob-before',
          toolName: 'custom.oob_tool',
          arguments: { input: { ok: true } },
        });
        expect(initialCall.output).toMatchObject({ ok: true, marker: 'OOB-TOOL' });
        expect(sandboxRunCount).toBe(1);

        // Quarantine out-of-band directly in PostgreSQL while tool is still in gateway!
        await pool.query(
          `UPDATE opc.capability_head
           SET quarantined = true, enabled = false, head_cas_version = head_cas_version + 1
           WHERE company_id = $1 AND capability_id = $2`,
          [companyA.companyId, oobCap.capabilityId],
        );
        expect(mcpGateway.hasScopedCompanyTool(companyA.companyId, 'custom.oob_tool')).toBe(true);

        // Invocation MUST fail closed with NOT_FOUND_OR_FORBIDDEN, run sandbox 0 additional times,
        // and evict ONLY the stale binding (leaving bystander intact).
        await expectOpcErrorCode(
          mcpGateway.callToolForCompany(companyA.companyId, {
            callId: 'call-oob-after-pg-quarantine',
            toolName: 'custom.oob_tool',
            arguments: { input: { blocked: true } },
          }),
          'NOT_FOUND_OR_FORBIDDEN',
        );
        expect(sandboxRunCount).toBe(1);
        expect(mcpGateway.hasScopedCompanyTool(companyA.companyId, 'custom.oob_tool')).toBe(false);
        expect(mcpGateway.hasScopedCompanyTool(companyA.companyId, 'custom.bystander_tool')).toBe(
          true,
        );

        // Part C: Invocation-time readVerified quarantine race — quarantine commits in PostgreSQL
        // AFTER invocation enters artifactStore.readVerified and BEFORE beforeSandboxRun acquires FOR SHARE!
        const invokeRaceCap = await buildRdProvenToolCapability({
          bus,
          artifactStore,
          companyId: companyA.companyId,
          founderPrincipalId: companyA.founderPrincipalId,
          producerPrincipalId: producer.result.principalId,
          reviewerPrincipalId: reviewer.result.principalId,
          slug: 'custom.invoke_read_race_tool',
          toolName: 'custom.invoke_read_race_tool',
          description: 'Invocation-time readVerified quarantine race tool',
          marker: 'INVOKE-READ-RACE',
          idPrefix: 'f004-invoke-race',
        });
        await publishCapability(bus, {
          companyId: companyA.companyId,
          actorPrincipalId: companyA.founderPrincipalId,
          idempotencyKey: 'f004-invoke-race-pub',
          capabilityId: invokeRaceCap.capabilityId,
          capabilityVersionId: invokeRaceCap.versionId,
          targetStatus: 'ACTIVE',
        });

        let pauseNextInvokeRead = false;
        let signalInvokeReadEntered!: () => void;
        const invokeReadEntered = new Promise<void>((resolveEnter) => {
          signalInvokeReadEntered = resolveEnter;
        });
        let releaseInvokeRead!: () => void;
        const invokeReadGate = new Promise<void>((resolveGate) => {
          releaseInvokeRead = resolveGate;
        });

        const invokeInterceptedStore = Object.create(artifactStore) as LocalArtifactStore;
        invokeInterceptedStore.readVerified = async (storageRef: string, expectedHash: string) => {
          const bytes = await artifactStore.readVerified(storageRef, expectedHash);
          if (pauseNextInvokeRead) {
            pauseNextInvokeRead = false;
            signalInvokeReadEntered();
            await invokeReadGate;
          }
          return bytes;
        };

        let invokeRaceSandboxRuns = 0;
        const invokeRaceSandboxRunner: SandboxRunnerPort = {
          async run(req) {
            invokeRaceSandboxRuns += 1;
            return await baseRunner.run(req);
          },
        };

        const mountedInvokeRace = await reconcileCapabilityHeadToGateway({
          pool,
          companyId: companyA.companyId,
          capabilityId: invokeRaceCap.capabilityId,
          mcpGateway,
          artifactStore: invokeInterceptedStore,
          sandboxRunner: invokeRaceSandboxRunner,
        });
        expect(mountedInvokeRace.registeredToolName).toBe('custom.invoke_read_race_tool');
        expect(
          mcpGateway.hasScopedCompanyTool(companyA.companyId, 'custom.invoke_read_race_tool'),
        ).toBe(true);

        // Arm the invocation-time readVerified pause and start calling the mounted tool
        pauseNextInvokeRead = true;
        const inFlightInvocation = mcpGateway.callToolForCompany(companyA.companyId, {
          callId: 'call-invoke-read-race',
          toolName: 'custom.invoke_read_race_tool',
          arguments: { input: { midReadQuarantine: true } },
        });

        // Wait until invocation has entered artifactStore.readVerified
        await invokeReadEntered;

        // Commit quarantineOrRevokeCapability in PostgreSQL while readVerified is paused!
        await quarantineOrRevokeCapability(bus, {
          companyId: companyA.companyId,
          actorPrincipalId: companyA.founderPrincipalId,
          idempotencyKey: 'f004-invoke-race-quarantine',
          capabilityId: invokeRaceCap.capabilityId,
          action: 'QUARANTINE',
          reason: 'Quarantined mid-invocation while readVerified was in flight',
        });

        // Resolve readVerified -> beforeSandboxRun FOR SHARE DB fence MUST block sandboxRunner.run!
        const invokeRaceRejection = expectOpcErrorCode(
          inFlightInvocation,
          'NOT_FOUND_OR_FORBIDDEN',
        );
        releaseInvokeRead();
        await invokeRaceRejection;

        expect(invokeRaceSandboxRuns).toBe(0);
        expect(
          mcpGateway.hasScopedCompanyTool(companyA.companyId, 'custom.invoke_read_race_tool'),
        ).toBe(false);
        expect(mcpGateway.hasScopedCompanyTool(companyA.companyId, 'custom.bystander_tool')).toBe(
          true,
        );
      } finally {
        await rm(tempArtifactDir, { recursive: true, force: true });
      }
    });
  });

  it('10) enforces F-005 live server reconciliation after direct CLI DB capability publish and quarantine without --server-url', async () => {
    await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
      const tempArtifactDir = await mkdtemp(join(tmpdir(), 'opc-batch2-f005-'));
      const bus = new CommandBus(pool);
      const artifactStore = new LocalArtifactStore(tempArtifactDir);
      const sandboxRunner = createDeterministicToolSandboxRunner();
      const mcpGateway = new ManagedMcpGateway();

      const app = createOpcServer({
        pool,
        bus,
        mcpGateway,
        artifactStore,
        sandboxRunner,
      });

      try {
        await app.ready();

        const companyA = await bootstrapCompany(pool, {
          companyName: 'F005 Direct CLI Reconcile Corp',
          capMicroUsd: microUsd(10_000_000n),
          quotaPolicy: DEFAULT_QUOTA,
          idempotencyKey: 'b2-f005-boot',
        });
        const tokenA = companyA.founderToken!;

        const producer = await createPrincipal(bus, {
          companyId: companyA.companyId,
          actorPrincipalId: companyA.founderPrincipalId,
          idempotencyKey: 'f005-producer',
          kind: 'agent',
          agentLifecycle: 'ACTIVE',
          name: 'F005-Producer',
          permissions: ['step.claim', 'step.result.submit', 'org.request.route', 'view.query'],
        });
        const reviewer = await createPrincipal(bus, {
          companyId: companyA.companyId,
          actorPrincipalId: companyA.founderPrincipalId,
          idempotencyKey: 'f005-reviewer',
          kind: 'human',
          name: 'F005-Reviewer',
          permissions: ['step.verify', 'view.query'],
        });

        const cliSlug = 'custom.cli_direct_sync';
        const cliCap = await buildRdProvenToolCapability({
          bus,
          artifactStore,
          companyId: companyA.companyId,
          founderPrincipalId: companyA.founderPrincipalId,
          producerPrincipalId: producer.result.principalId,
          reviewerPrincipalId: reviewer.result.principalId,
          slug: cliSlug,
          toolName: cliSlug,
          description: 'Tool published and quarantined via direct DB CLI',
          marker: 'CLI-DIRECT-SYNC',
          idPrefix: 'f005-cli',
        });

        // Before CLI publish: tool is not visible on running server
        const beforeTools = await app.inject({
          method: 'GET',
          url: '/api/mcp/tools',
          headers: { authorization: `Bearer ${tokenA}` },
        });
        expect(beforeTools.statusCode).toBe(200);
        expect(
          (beforeTools.json() as { tools: Array<{ name: string }> }).tools.map((t) => t.name),
        ).not.toContain(cliSlug);

        // Direct DB CLI publish WITHOUT --server-url
        const cliPub = await runCli(
          [
            'capability',
            'publish',
            '--token',
            tokenA,
            '--capability-id',
            cliCap.capabilityId,
            '--version-id',
            cliCap.versionId,
            '--target-status',
            'ACTIVE',
            '--reason',
            'Direct CLI DB publish without server-url',
            '--idempotency-key',
            'f005-cli-pub',
          ],
          { pool, bus },
        );
        expect(cliPub.exitCode).toBe(0);

        // Running server's GET /api/mcp/tools IMMEDIATELY reconciles and shows the published tool
        const afterPubTools = await app.inject({
          method: 'GET',
          url: '/api/mcp/tools',
          headers: { authorization: `Bearer ${tokenA}` },
        });
        expect(afterPubTools.statusCode).toBe(200);
        expect(
          (afterPubTools.json() as { tools: Array<{ name: string }> }).tools.map((t) => t.name),
        ).toContain(cliSlug);

        const callAfterPub = await mcpGateway.callToolForCompany(companyA.companyId, {
          callId: 'call-f005-after-pub',
          toolName: cliSlug,
          arguments: { input: { fromCli: true } },
        });
        expect(callAfterPub.output).toMatchObject({ ok: true, marker: 'CLI-DIRECT-SYNC' });

        // Direct DB CLI quarantine WITHOUT --server-url
        const cliQuarantine = await runCli(
          [
            'capability',
            'quarantine',
            '--token',
            tokenA,
            '--capability-id',
            cliCap.capabilityId,
            '--reason',
            'Direct CLI DB quarantine without server-url',
            '--idempotency-key',
            'f005-cli-quarantine',
          ],
          { pool, bus },
        );
        expect(cliQuarantine.exitCode).toBe(0);

        // Running server's GET /api/mcp/tools IMMEDIATELY hides it and callToolForCompany refuses it
        const afterQTools = await app.inject({
          method: 'GET',
          url: '/api/mcp/tools',
          headers: { authorization: `Bearer ${tokenA}` },
        });
        expect(afterQTools.statusCode).toBe(200);
        expect(
          (afterQTools.json() as { tools: Array<{ name: string }> }).tools.map((t) => t.name),
        ).not.toContain(cliSlug);

        await expectOpcErrorCode(
          mcpGateway.callToolForCompany(companyA.companyId, {
            callId: 'call-f005-after-quarantine',
            toolName: cliSlug,
            arguments: { input: { blocked: true } },
          }),
          'NOT_FOUND_OR_FORBIDDEN',
        );
      } finally {
        await app.close();
        await rm(tempArtifactDir, { recursive: true, force: true });
      }
    });
  });

  it('11) enforces F-006 trusted same-tenant R&D proposal provenance and strict artifact authority (blocks cross-tenant blob theft, self-asserted artifact_version without change_proposal, and spec_json overrides)', async () => {
    await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
      const tempArtifactDir = await mkdtemp(join(tmpdir(), 'opc-batch2-f006-'));
      const bus = new CommandBus(pool);
      const artifactStore = new LocalArtifactStore(tempArtifactDir);
      const sandboxRunner = createDeterministicToolSandboxRunner();
      const mcpGateway = new ManagedMcpGateway();

      try {
        const companyA = await bootstrapCompany(pool, {
          companyName: 'F006 Provenance Victim Alpha',
          capMicroUsd: microUsd(10_000_000n),
          quotaPolicy: DEFAULT_QUOTA,
          idempotencyKey: 'b2-f006-boot-a',
        });
        const companyB = await bootstrapCompany(pool, {
          companyName: 'F006 Provenance Attacker Beta',
          capMicroUsd: microUsd(10_000_000n),
          quotaPolicy: DEFAULT_QUOTA,
          idempotencyKey: 'b2-f006-boot-b',
        });

        const producerA = await createPrincipal(bus, {
          companyId: companyA.companyId,
          actorPrincipalId: companyA.founderPrincipalId,
          idempotencyKey: 'f006-prod-a',
          kind: 'agent',
          agentLifecycle: 'ACTIVE',
          name: 'F006-Producer-A',
          permissions: ['step.claim', 'step.result.submit', 'org.request.route', 'view.query'],
        });
        const reviewerA = await createPrincipal(bus, {
          companyId: companyA.companyId,
          actorPrincipalId: companyA.founderPrincipalId,
          idempotencyKey: 'f006-rev-a',
          kind: 'human',
          name: 'F006-Reviewer-A',
          permissions: ['step.verify', 'view.query'],
        });
        const producerB = await createPrincipal(bus, {
          companyId: companyB.companyId,
          actorPrincipalId: companyB.founderPrincipalId,
          idempotencyKey: 'f006-prod-b',
          kind: 'agent',
          agentLifecycle: 'ACTIVE',
          name: 'F006-Producer-B',
          permissions: ['org.request.route', 'view.query'],
        });
        const reviewerB = await createPrincipal(bus, {
          companyId: companyB.companyId,
          actorPrincipalId: companyB.founderPrincipalId,
          idempotencyKey: 'f006-rev-b',
          kind: 'human',
          name: 'F006-Reviewer-B',
          permissions: ['step.verify', 'view.query'],
        });

        // Positive control: Company A creates two real R&D-proven tools via proposeChange + runSandboxedRdTask
        const rdToolA1 = await buildRdProvenToolCapability({
          bus,
          artifactStore,
          companyId: companyA.companyId,
          founderPrincipalId: companyA.founderPrincipalId,
          producerPrincipalId: producerA.result.principalId,
          reviewerPrincipalId: reviewerA.result.principalId,
          slug: 'custom.alpha_rd_legit_1',
          toolName: 'custom.alpha_rd_legit_1',
          description: 'Alpha legitimate R&D tool #1',
          marker: 'ALPHA-RD-1',
          idPrefix: 'f006-rd-a1',
        });
        await publishCapability(bus, {
          companyId: companyA.companyId,
          actorPrincipalId: companyA.founderPrincipalId,
          idempotencyKey: 'f006-rd-a1-pub',
          capabilityId: rdToolA1.capabilityId,
          capabilityVersionId: rdToolA1.versionId,
          targetStatus: 'ACTIVE',
        });
        const legitReconcile = await reconcileCapabilityHeadToGateway({
          pool,
          companyId: companyA.companyId,
          capabilityId: rdToolA1.capabilityId,
          mcpGateway,
          artifactStore,
          sandboxRunner,
        });
        expect(legitReconcile.registeredToolName).toBe('custom.alpha_rd_legit_1');
        const legitCall = await mcpGateway.callToolForCompany(companyA.companyId, {
          callId: 'call-f006-legit-a1',
          toolName: 'custom.alpha_rd_legit_1',
          arguments: { input: { ok: true } },
        });
        expect(legitCall.output).toMatchObject({ ok: true, marker: 'ALPHA-RD-1' });

        const rdToolA2 = await buildRdProvenToolCapability({
          bus,
          artifactStore,
          companyId: companyA.companyId,
          founderPrincipalId: companyA.founderPrincipalId,
          producerPrincipalId: producerA.result.principalId,
          reviewerPrincipalId: reviewerA.result.principalId,
          slug: 'custom.alpha_rd_legit_2',
          toolName: 'custom.alpha_rd_legit_2',
          description: 'Alpha legitimate R&D tool #2',
          marker: 'ALPHA-RD-2',
          idPrefix: 'f006-rd-a2',
        });

        // (a) Cross-tenant blob theft: Company B registers & publishes a Tool referencing Company A's
        // R&D storage_ref + content_hash in shared LocalArtifactStore -> MUST be refused fail-closed!
        const stolenReg = await registerCapabilityVersion(bus, {
          companyId: companyB.companyId,
          actorPrincipalId: producerB.result.principalId,
          idempotencyKey: 'f006-b-steal-reg',
          slug: 'custom.stolen_alpha_tool',
          kind: 'Tool',
          description: 'Cross-tenant stolen blob reference',
          artifactRef: rdToolA1.storageRef,
          contentHash: rdToolA1.contentHash,
          spec: {
            toolName: 'custom.stolen_alpha_tool',
            scriptStorageRef: rdToolA1.storageRef,
            scriptContentHash: rdToolA1.contentHash,
          },
          worstCaseCostMicroUsd: microUsd(100n),
        });
        await recordCapabilityEvaluation(bus, {
          companyId: companyB.companyId,
          actorPrincipalId: reviewerB.result.principalId,
          idempotencyKey: 'f006-b-steal-eval',
          capabilityVersionId: stolenReg.result.version.versionId,
          datasetRef: 'holdout:f006-steal',
          datasetHash: sha256Hex('ds:f006-steal'),
          rubricHash: sha256Hex('rubric:f006-steal'),
          verdict: 'PASS',
          profileMetrics: { sampleSize: 5, observedPasses: 5, unknownCount: 0 },
        });
        await publishCapability(bus, {
          companyId: companyB.companyId,
          actorPrincipalId: companyB.founderPrincipalId,
          idempotencyKey: 'f006-b-steal-pub',
          capabilityId: stolenReg.result.capability.capabilityId,
          capabilityVersionId: stolenReg.result.version.versionId,
          targetStatus: 'ACTIVE',
        });

        const stolenReconcile = await reconcileCapabilityHeadToGateway({
          pool,
          companyId: companyB.companyId,
          capabilityId: stolenReg.result.capability.capabilityId,
          mcpGateway,
          artifactStore,
          sandboxRunner,
        });
        expect(stolenReconcile.registeredToolName).toBeNull();

        const hydrateB = await hydratePromotedToolsFromDb({
          pool,
          companyId: companyB.companyId,
          mcpGateway,
          artifactStore,
          sandboxRunner,
        });
        expect(hydrateB.hydratedCount).toBe(0);
        expect(hydrateB.skippedCount).toBeGreaterThanOrEqual(1);
        expect(mcpGateway.hasScopedCompanyTool(companyB.companyId, 'custom.stolen_alpha_tool')).toBe(
          false,
        );
        await expectOpcErrorCode(
          mcpGateway.callToolForCompany(companyB.companyId, {
            callId: 'call-f006-stolen',
            toolName: 'custom.stolen_alpha_tool',
            arguments: { input: {} },
          }),
          'NOT_FOUND_OR_FORBIDDEN',
        );

        // (b) Same-tenant registerArtifact + independent verifyStep(PASS) (`opc.artifact_version`)
        // WITHOUT an R&D `opc.change_proposal` binding MUST ALSO be refused fail-closed!
        const selfAssertedArt = await writeAndVerifyTenantToolArtifact({
          bus,
          artifactStore,
          companyId: companyA.companyId,
          founderPrincipalId: companyA.founderPrincipalId,
          producerPrincipalId: producerA.result.principalId,
          verifierPrincipalId: reviewerA.result.principalId,
          logicalId: 'tools/self-asserted-alpha.py',
          scriptSource: '# MARKER=SELF-ASSERTED-ONLY\nprint("forged")\n',
          idPrefix: 'f006-self-asserted',
        });

        const selfAssertedReg = await registerCapabilityVersion(bus, {
          companyId: companyA.companyId,
          actorPrincipalId: producerA.result.principalId,
          idempotencyKey: 'f006-a-self-asserted-reg',
          slug: 'custom.self_asserted_artifact_tool',
          kind: 'Tool',
          description: 'Same-tenant artifact_version + verifyStep(PASS) without change_proposal',
          artifactRef: selfAssertedArt.storageRef,
          contentHash: selfAssertedArt.contentHash,
          spec: {
            toolName: 'custom.self_asserted_artifact_tool',
            scriptStorageRef: selfAssertedArt.storageRef,
            scriptContentHash: selfAssertedArt.contentHash,
          },
          worstCaseCostMicroUsd: microUsd(100n),
        });
        await recordCapabilityEvaluation(bus, {
          companyId: companyA.companyId,
          actorPrincipalId: reviewerA.result.principalId,
          idempotencyKey: 'f006-a-self-asserted-eval',
          capabilityVersionId: selfAssertedReg.result.version.versionId,
          datasetRef: 'holdout:f006-self-asserted',
          datasetHash: sha256Hex('ds:f006-self-asserted'),
          rubricHash: sha256Hex('rubric:f006-self-asserted'),
          verdict: 'PASS',
          profileMetrics: { sampleSize: 5, observedPasses: 5, unknownCount: 0 },
        });
        await publishCapability(bus, {
          companyId: companyA.companyId,
          actorPrincipalId: companyA.founderPrincipalId,
          idempotencyKey: 'f006-a-self-asserted-pub',
          capabilityId: selfAssertedReg.result.capability.capabilityId,
          capabilityVersionId: selfAssertedReg.result.version.versionId,
          targetStatus: 'ACTIVE',
        });

        const selfAssertedReconcile = await reconcileCapabilityHeadToGateway({
          pool,
          companyId: companyA.companyId,
          capabilityId: selfAssertedReg.result.capability.capabilityId,
          mcpGateway,
          artifactStore,
          sandboxRunner,
        });
        expect(selfAssertedReconcile.registeredToolName).toBeNull();
        expect(
          mcpGateway.hasScopedCompanyTool(companyA.companyId, 'custom.self_asserted_artifact_tool'),
        ).toBe(false);

        const hydrateA = await hydratePromotedToolsFromDb({
          pool,
          companyId: companyA.companyId,
          mcpGateway,
          artifactStore,
          sandboxRunner,
        });
        expect(hydrateA.hydratedTools.map((t) => t.toolName)).toContain('custom.alpha_rd_legit_1');
        expect(hydrateA.hydratedTools.map((t) => t.toolName)).not.toContain(
          'custom.self_asserted_artifact_tool',
        );
        expect(hydrateA.skippedCount).toBeGreaterThanOrEqual(1);
        await expectOpcErrorCode(
          mcpGateway.callToolForCompany(companyA.companyId, {
            callId: 'call-f006-self-asserted',
            toolName: 'custom.self_asserted_artifact_tool',
            arguments: { input: {} },
          }),
          'NOT_FOUND_OR_FORBIDDEN',
        );

        // (c) Same-company Tool where spec_json.scriptStorageRef disagrees with cv.artifact_ref
        // -> MUST be refused fail-closed EVEN WHEN a same-tenant opc.change_proposal binds cv.artifact_ref!
        const overrideReg = await registerCapabilityVersion(bus, {
          companyId: companyA.companyId,
          actorPrincipalId: producerA.result.principalId,
          idempotencyKey: 'f006-a-override-reg',
          slug: 'custom.spec_override_tool',
          kind: 'Tool',
          description: 'Spec scriptStorageRef diverges from capability_version.artifact_ref',
          artifactRef: rdToolA1.storageRef,
          contentHash: rdToolA1.contentHash,
          spec: {
            toolName: 'custom.spec_override_tool',
            scriptStorageRef: rdToolA2.storageRef,
            scriptContentHash: rdToolA2.contentHash,
          },
          worstCaseCostMicroUsd: microUsd(100n),
        });
        const overrideProp = await proposeChange(bus, {
          companyId: companyA.companyId,
          actorPrincipalId: producerA.result.principalId,
          idempotencyKey: 'f006-a-override-prop',
          title: 'Proposal bound to cv.artifact_ref while spec_json diverges',
          targetCapabilitySlug: 'custom.spec_override_tool',
          touchedPaths: ['tools/spec_override/tool.py'],
          costCapMicroUsd: microUsd(50_000n),
        });
        await pool.query(
          `UPDATE opc.change_proposal
           SET status = 'REVIEW',
               implementer_principal_id = $3,
               target_capability_version_id = $4,
               rd_artifact_ref = $5,
               version = version + 1
           WHERE company_id = $1 AND id = $2`,
          [
            companyA.companyId,
            overrideProp.result.proposalId,
            producerA.result.principalId,
            overrideReg.result.version.versionId,
            rdToolA1.storageRef,
          ],
        );
        await recordCapabilityEvaluation(bus, {
          companyId: companyA.companyId,
          actorPrincipalId: reviewerA.result.principalId,
          idempotencyKey: 'f006-a-override-eval',
          capabilityVersionId: overrideReg.result.version.versionId,
          datasetRef: 'holdout:f006-override',
          datasetHash: sha256Hex('ds:f006-override'),
          rubricHash: sha256Hex('rubric:f006-override'),
          verdict: 'PASS',
          profileMetrics: { sampleSize: 5, observedPasses: 5, unknownCount: 0 },
        });
        await publishCapability(bus, {
          companyId: companyA.companyId,
          actorPrincipalId: companyA.founderPrincipalId,
          idempotencyKey: 'f006-a-override-pub',
          capabilityId: overrideReg.result.capability.capabilityId,
          capabilityVersionId: overrideReg.result.version.versionId,
          targetStatus: 'ACTIVE',
        });

        const overrideReconcile = await reconcileCapabilityHeadToGateway({
          pool,
          companyId: companyA.companyId,
          capabilityId: overrideReg.result.capability.capabilityId,
          mcpGateway,
          artifactStore,
          sandboxRunner,
        });
        expect(overrideReconcile.registeredToolName).toBeNull();
        expect(
          mcpGateway.hasScopedCompanyTool(companyA.companyId, 'custom.spec_override_tool'),
        ).toBe(false);
        await expectOpcErrorCode(
          mcpGateway.callToolForCompany(companyA.companyId, {
            callId: 'call-f006-override',
            toolName: 'custom.spec_override_tool',
            arguments: { input: {} },
          }),
          'NOT_FOUND_OR_FORBIDDEN',
        );
      } finally {
        await rm(tempArtifactDir, { recursive: true, force: true });
      }
    });
  });

  it('12) enforces F-007 post-rollback DENY audit for CREATED agent calling recordAttemptOutcome with non-existent dispatchAttemptId while preserving NOT_FOUND_OR_FORBIDDEN for active actors', async () => {
    await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
      const bus = new CommandBus(pool);
      const company = await bootstrapCompany(pool, {
        companyName: 'F007 CommitAction Audit Corp',
        capMicroUsd: microUsd(10_000_000n),
        quotaPolicy: DEFAULT_QUOTA,
        idempotencyKey: 'b2-f007-boot',
      });

      const createdAgent = await createPrincipal(bus, {
        companyId: company.companyId,
        actorPrincipalId: company.founderPrincipalId,
        idempotencyKey: 'f007-created-agent',
        kind: 'agent',
        name: 'F007-Unactivated-Agent',
        agentLifecycle: 'CREATED',
        active: true,
        permissions: ['action.commit', 'view.query'],
      });
      expect(createdAgent.result.agentLifecycle).toBe('CREATED');
      expect(createdAgent.result.active).toBe(true);

      const beforeRes = await pool.query<{ readonly cnt: string }>(
        `SELECT COUNT(*)::text AS cnt
         FROM opc.audit_log
         WHERE company_id = $1 AND principal_id = $2 AND decision = 'DENY'`,
        [company.companyId, createdAgent.result.principalId],
      );
      const beforeDenyCount = Number.parseInt(beforeRes.rows[0]!.cnt, 10);

      // CREATED agent calls recordAttemptOutcome with non-existent dispatchAttemptId & no explicit lease
      await expectOpcErrorCode(
        recordAttemptOutcome(bus, {
          companyId: company.companyId,
          actorPrincipalId: createdAgent.result.principalId,
          idempotencyKey: 'f007-created-record-outcome',
          dispatchAttemptId: randomUUID(),
          outcome: 'UNKNOWN',
        }),
        'FORBIDDEN',
      );

      const afterRes = await pool.query<{
        readonly operation: string;
        readonly decision: string;
        readonly reason: string | null;
      }>(
        `SELECT operation, decision, reason
         FROM opc.audit_log
         WHERE company_id = $1 AND principal_id = $2 AND decision = 'DENY'
         ORDER BY created_at DESC`,
        [company.companyId, createdAgent.result.principalId],
      );
      expect(afterRes.rows.length).toBe(beforeDenyCount + 1);
      expect(afterRes.rows[0]!.operation).toBe('CommitAction');
      expect(afterRes.rows[0]!.decision).toBe('DENY');

      // Positive precedence check: otherwise authorized ACTIVE agent gets NOT_FOUND_OR_FORBIDDEN
      const activeAgent = await createPrincipal(bus, {
        companyId: company.companyId,
        actorPrincipalId: company.founderPrincipalId,
        idempotencyKey: 'f007-active-agent',
        kind: 'agent',
        name: 'F007-Active-Agent',
        agentLifecycle: 'ACTIVE',
        active: true,
        permissions: ['action.commit', 'view.query'],
      });

      await expectOpcErrorCode(
        recordAttemptOutcome(bus, {
          companyId: company.companyId,
          actorPrincipalId: activeAgent.result.principalId,
          idempotencyKey: 'f007-active-record-outcome',
          dispatchAttemptId: randomUUID(),
          outcome: 'UNKNOWN',
        }),
        'NOT_FOUND_OR_FORBIDDEN',
      );
    });
  });

  it('13) enforces F-008 idempotent POST /api/mcp/servers/:id/disconnect retries and cross-tenant disconnect isolation', async () => {
    await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
      const bus = new CommandBus(pool);
      const mcpGateway = new ManagedMcpGateway();
      const externalMcpManager = new ExternalMcpManager({ mcpGateway });
      const mockHttpMcp = await startMockHttpMcpServer('ping_status');
      const app = createOpcServer({
        pool,
        bus,
        mcpGateway,
        externalMcpManager,
      });

      try {
        await app.ready();

        const companyA = await bootstrapCompany(pool, {
          companyName: 'F008 Disconnect Alpha',
          capMicroUsd: microUsd(10_000_000n),
          quotaPolicy: DEFAULT_QUOTA,
          idempotencyKey: 'b2-f008-boot-a',
        });
        const companyB = await bootstrapCompany(pool, {
          companyName: 'F008 Disconnect Beta',
          capMicroUsd: microUsd(10_000_000n),
          quotaPolicy: DEFAULT_QUOTA,
          idempotencyKey: 'b2-f008-boot-b',
        });

        // Company A connects an HTTP external MCP server
        const connectA = await app.inject({
          method: 'POST',
          url: '/api/mcp/servers',
          headers: { authorization: `Bearer ${companyA.founderToken!}` },
          payload: {
            transport: 'http',
            serverId: 'http-idem',
            url: mockHttpMcp.url,
          },
        });
        expect(connectA.statusCode).toBe(201);
        expect(
          mcpGateway.hasScopedCompanyTool(companyA.companyId, 'mcp.http-idem.ping_status'),
        ).toBe(true);

        // Foreign tenant Company B disconnects 'http-idem' -> HTTP 200 { disconnected: true, removedToolsCount: 0 }
        // AND leaves Company A's connection & tools completely intact!
        const foreignDisconnect = await app.inject({
          method: 'POST',
          url: '/api/mcp/servers/http-idem/disconnect',
          headers: { authorization: `Bearer ${companyB.founderToken!}` },
        });
        expect(foreignDisconnect.statusCode).toBe(200);
        expect(foreignDisconnect.json()).toEqual({
          serverId: 'http-idem',
          disconnected: true,
          removedToolsCount: 0,
        });
        expect(
          mcpGateway.hasScopedCompanyTool(companyA.companyId, 'mcp.http-idem.ping_status'),
        ).toBe(true);
        expect(externalMcpManager.listServers(companyA.companyId)).toHaveLength(1);

        // Company A disconnects 'http-idem' (first call removes 1 tool)
        const disconnectA1 = await app.inject({
          method: 'POST',
          url: '/api/mcp/servers/http-idem/disconnect',
          headers: { authorization: `Bearer ${companyA.founderToken!}` },
        });
        expect(disconnectA1.statusCode).toBe(200);
        expect(disconnectA1.json()).toEqual({
          serverId: 'http-idem',
          disconnected: true,
          removedToolsCount: 1,
        });
        expect(
          mcpGateway.hasScopedCompanyTool(companyA.companyId, 'mcp.http-idem.ping_status'),
        ).toBe(false);

        // Company A retries disconnect on the already-disconnected server -> HTTP 200 idempotent no-op!
        const disconnectA2 = await app.inject({
          method: 'POST',
          url: '/api/mcp/servers/http-idem/disconnect',
          headers: { authorization: `Bearer ${companyA.founderToken!}` },
        });
        expect(disconnectA2.statusCode).toBe(200);
        expect(disconnectA2.json()).toEqual({
          serverId: 'http-idem',
          disconnected: true,
          removedToolsCount: 0,
        });
      } finally {
        await app.close();
        await mockHttpMcp.close();
      }
    });
  });
});
