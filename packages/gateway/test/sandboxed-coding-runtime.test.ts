import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { OpcError, canonicalizeJson, nonNegativeMicroUsd } from '@opc/shared';
import {
  DockerSandboxRunner,
  HOLDOUT_NEWS_BATCH_V1,
  LocalArtifactStore,
  ManagedMcpGateway,
  SandboxedCodingRuntimeAdapter,
  createNewsDeduperCodingTaskInput,
  createPromotedSandboxedMcpTool,
  type CodingRuntimePort,
  type SandboxRunnerPort,
} from '../src/index.js';

const execFileAsync = promisify(execFile);

async function listManagedContainersByPrefix(prefix: string): Promise<string> {
  const { stdout } = await execFileAsync('docker', [
    'ps',
    '-a',
    '--filter',
    'label=opc.managed=true',
    '--filter',
    `name=${prefix}`,
    '--format',
    '{{.ID}} {{.Names}} {{.Status}}',
  ]);
  return stdout.trim();
}

function sha256Canonical(value: unknown): string {
  return createHash('sha256').update(canonicalizeJson(value), 'utf8').digest('hex');
}

describe('SandboxedCodingRuntimeAdapter & ManagedMcpGateway revocation', () => {
  it('describes capabilities and runs offline python builder inside Docker networkMode=none with SHA-256 LocalArtifactStore persistence', async () => {
    const tempStoreDir = await mkdtemp(join(tmpdir(), 'opc-coding-store-'));
    const containerPrefix = `opc-sbx-gw1-${randomUUID().slice(0, 6)}-`;
    try {
      const sandboxRunner = new DockerSandboxRunner({ containerNamePrefix: containerPrefix });
      const artifactStore = new LocalArtifactStore(tempStoreDir);
      const companyId = randomUUID();
      const adapter = new SandboxedCodingRuntimeAdapter({
        sandboxRunner,
        artifactStore,
        companyId,
      });

      const port: CodingRuntimePort = adapter;
      const caps = port.describe();
      expect(caps.runtimeId).toBe('sandboxed-docker-coding');
      expect(caps.lifecycle.start).toBe('supported');
      expect(caps.lifecycle.artifacts).toBe('supported');

      const clientRequestKey = `rd-req-${randomUUID()}`;
      const buildReq = createNewsDeduperCodingTaskInput({
        taskId: `task-${randomUUID().slice(0, 8)}`,
        workspacePath: '/workspace',
        clientRequestKey,
        companyId,
      });

      const buildRes = await adapter.runSandboxedBuild(buildReq);
      expect(buildRes.result.status).toBe('completed');
      expect(buildRes.result.exitCode).toBe(0);
      expect(buildRes.clientRequestKey).toBe(clientRequestKey);
      expect(buildRes.receipt?.['status']).toBe('completed');
      expect(buildRes.receipt?.['clientRequestKey']).toBe(clientRequestKey);

      const deduperScript = buildRes.outputFiles['tools/news_deduper/dedupe_news.py'];
      expect(deduperScript).toBeTypeOf('string');
      expect(deduperScript!.length).toBeGreaterThan(100);
      expect(buildRes.diffText).toContain('+++ b/tools/news_deduper/dedupe_news.py');

      expect(buildRes.storedArtifacts.length).toBeGreaterThanOrEqual(3);
      const scriptArtifact = buildRes.storedArtifacts.find(
        (a) => a.path === 'tools/news_deduper/dedupe_news.py',
      );
      expect(scriptArtifact).toBeDefined();
      expect(scriptArtifact?.sha256).toMatch(/^[0-9a-f]{64}$/);
      expect(scriptArtifact?.storageRef).toBeTypeOf('string');

      const verifiedBytes = await artifactStore.readVerified(
        scriptArtifact!.storageRef!,
        scriptArtifact!.sha256!,
      );
      expect(Buffer.from(verifiedBytes).toString('utf8')).toBe(deduperScript);

      // Verify generated deduper runs cleanly on label-stripped HOLDOUT_NEWS_BATCH_V1
      const strippedItems = HOLDOUT_NEWS_BATCH_V1.items.map((item) => ({
        id: item.id,
        source: item.source,
        publishedAt: item.publishedAt,
        title: item.title,
        url: item.url,
        summary: item.summary,
        tags: [...item.tags],
      }));

      const verifyRun = await sandboxRunner.run({
        runId: `verify-${randomUUID().slice(0, 8)}`,
        networkMode: 'none',
        timeoutMs: 15_000,
        inputFiles: {
          'script.py': verifiedBytes,
          'input.json': JSON.stringify({
            datasetId: HOLDOUT_NEWS_BATCH_V1.datasetId,
            items: strippedItems,
          }),
        },
        outputFilePaths: ['output.json'],
        command: ['python3', '/input/script.py', '/input/input.json', '/output/output.json'],
      });

      expect(verifyRun.timedOut).toBe(false);
      expect(verifyRun.exitCode).toBe(0);
      expect(verifyRun.outputs['output.json']).toBeTypeOf('string');

      const parsedOutput = JSON.parse(verifyRun.outputs['output.json']!) as unknown;
      expect(sha256Canonical(parsedOutput)).toBe(HOLDOUT_NEWS_BATCH_V1.expectedContentSha256);
      expect(await listManagedContainersByPrefix(containerPrefix)).toBe('');
    } finally {
      await rm(tempStoreDir, { recursive: true, force: true });
    }
  }, 30_000);

  it('blocks host secret leakage and rejects secret env keys or restricted networkMode fail-closed (RCX-02)', async () => {
    const containerPrefix = `opc-sbx-gw2-${randomUUID().slice(0, 6)}-`;
    const sandboxRunner = new DockerSandboxRunner({ containerNamePrefix: containerPrefix });
    const adapter = new SandboxedCodingRuntimeAdapter({ sandboxRunner });

    const prevOpenAi = process.env.OPENAI_API_KEY;
    const prevDbUrl = process.env.DATABASE_URL;
    process.env.OPENAI_API_KEY = 'sk-host-canary-do-not-leak';
    process.env.DATABASE_URL = 'postgres://user:pass@localhost:54329/secret';

    try {
      // 1. Host process.env secrets must never appear inside container
      const envProbe = await adapter.runSandboxedBuild({
        taskId: `env-probe-${randomUUID().slice(0, 8)}`,
        workspacePath: '/workspace',
        prompt: 'Inspect container env',
        clientRequestKey: `probe-${randomUUID()}`,
        env: { PUBLIC_FLAG: 'safe-value' },
        outputFilePaths: ['receipt.json'],
        command: [
          'python3',
          '-c',
          [
            'import json, os',
            "with open('/input/task.json', 'r', encoding='utf-8') as f:",
            '  task = json.load(f)',
            'print("\\n".join(f"{k}={v}" for k, v in sorted(os.environ.items())))',
            "with open('/output/receipt.json', 'w', encoding='utf-8') as out:",
            "  json.dump({'status': 'completed', 'clientRequestKey': task['clientRequestKey'], 'summary': 'ok'}, out)",
          ].join('\n'),
        ],
      });
      expect(envProbe.result.status).toBe('completed');
      expect(envProbe.stdout).toContain('PUBLIC_FLAG=safe-value');
      expect(envProbe.stdout).not.toContain('sk-host-canary-do-not-leak');
      expect(envProbe.stdout).not.toContain('postgres://user:pass');
      expect(envProbe.stdout).not.toContain('OPENAI_API_KEY');
      expect(envProbe.stdout).not.toContain('DATABASE_URL');

      // 2. Explicit secret & prototype keys in req.env must throw FORBIDDEN fail-closed
      const blockedKeys = [
        'DATABASE_URL',
        'PGPASSWORD',
        'PGUSER',
        'PGHOST',
        'PGDATABASE',
        'PGSSLKEY',
        'PGSSLCERT',
        'OPC_API_TOKEN',
        'AUTHORIZATION',
        'OPENAI_API_KEY',
        'ANTHROPIC_API_KEY',
        'GEMINI_API_KEY',
        'GOOGLE_API_KEY',
        'AWS_SECRET_ACCESS_KEY',
        'SSH_AUTH_SOCK',
        'HTTP_PROXY',
        'HTTPS_PROXY',
        'ALL_PROXY',
        'NO_PROXY',
        'FTP_PROXY',
        'AUTH_HEADER',
        'SERVICE_AUTH',
        'SESSION_SECRET',
        'OAUTH_TOKEN',
        'GCP_PROJECT',
        'AZURE_CLIENT_ID',
        'BEARER_VALUE',
        'SSL_CERT_PEM',
        'KEY_PASSPHRASE',
        'MASTER_KEY',
        'TLS_CERT',
        'WEBHOOK_HMAC',
        'SESSION_COOKIE',
        'CUSTOM_SECRET',
        'GITHUB_TOKEN',
        'SERVICE_API_KEY',
        'ADMIN_PASSWORD',
        'SIGNING_PRIVATE_KEY',
        'VAULT_CREDENTIAL',
        'REPLICA_DSN',
        'constructor',
        'prototype',
      ];

      for (const badKey of blockedKeys) {
        const badEnv: Record<string, string> = {};
        Object.defineProperty(badEnv, badKey, {
          value: 'should-be-blocked',
          enumerable: true,
          configurable: true,
          writable: true,
        });
        await expect(
          adapter.runTask({
            taskId: 'blocked-secret-test',
            workspacePath: '/workspace',
            prompt: 'noop',
            env: badEnv,
          }),
        ).rejects.toMatchObject({
          name: 'OpcError',
          code: 'FORBIDDEN',
        });
      }

      // Prototype-polluting __proto__ in req.env (via defineProperty & tampered prototype) must throw FORBIDDEN
      const protoOwnEnv: Record<string, string> = {};
      Object.defineProperty(protoOwnEnv, '__proto__', {
        value: 'pollute',
        enumerable: true,
        configurable: true,
        writable: true,
      });
      await expect(
        adapter.runTask({
          taskId: 'blocked-proto-env',
          workspacePath: '/workspace',
          prompt: 'noop',
          env: protoOwnEnv,
        }),
      ).rejects.toMatchObject({
        name: 'OpcError',
        code: 'FORBIDDEN',
      });

      // 2b. Secret & prototype keys in req.metadata must throw FORBIDDEN before task.json serialization
      for (const badMetaKey of ['OPENAI_API_KEY', 'PGPASSWORD', 'MASTER_KEY', 'constructor', 'prototype']) {
        const badMeta: Record<string, string> = { client_request_key: 'valid-key-1' };
        Object.defineProperty(badMeta, badMetaKey, {
          value: 'leak',
          enumerable: true,
          configurable: true,
          writable: true,
        });
        await expect(
          adapter.runTask({
            taskId: 'blocked-meta-secret',
            workspacePath: '/workspace',
            prompt: 'noop',
            metadata: badMeta,
          }),
        ).rejects.toMatchObject({
          name: 'OpcError',
          code: 'FORBIDDEN',
        });
      }

      const protoMeta = JSON.parse('{"client_request_key":"k1","__proto__":"evil"}') as Record<
        string,
        string
      >;
      await expect(
        adapter.runTask({
          taskId: 'blocked-meta-proto',
          workspacePath: '/workspace',
          prompt: 'noop',
          metadata: protoMeta,
        }),
      ).rejects.toMatchObject({
        name: 'OpcError',
        code: 'FORBIDDEN',
      });

      // Valid metadata with client_request_key succeeds cleanly (verified with fast stub runner)
      const validMetaRunner: SandboxRunnerPort = {
        run: vi.fn(async (req) => {
          expect(req.networkMode).toBe('none');
          const taskJson = JSON.parse(String(req.inputFiles?.['task.json'] ?? '{}')) as {
            readonly clientRequestKey?: string;
            readonly metadata?: Record<string, string>;
          };
          expect(taskJson.clientRequestKey).toBe('meta-valid-key-1');
          expect(taskJson.metadata?.['client_request_key']).toBe('meta-valid-key-1');
          return {
            runId: req.runId,
            exitCode: 0,
            stdout: '',
            stderr: '',
            timedOut: false,
            durationMs: 1,
            outputs: {
              'receipt.json': JSON.stringify({
                status: 'completed',
                clientRequestKey: 'meta-valid-key-1',
                summary: 'ok',
              }),
            },
          };
        }),
      };
      const metaAdapter = new SandboxedCodingRuntimeAdapter({ sandboxRunner: validMetaRunner });
      const validMetaRes = await metaAdapter.runTask({
        taskId: 'valid-meta-task',
        workspacePath: '/workspace',
        prompt: 'valid metadata',
        metadata: { client_request_key: 'meta-valid-key-1' },
      });
      expect(validMetaRes.status).toBe('completed');

      // 3. Constructor defaultEnv with secret key must also throw FORBIDDEN
      expect(
        () =>
          new SandboxedCodingRuntimeAdapter({
            sandboxRunner,
            defaultEnv: { OPENAI_API_KEY: 'sk-bad' },
          }),
      ).toThrowError(OpcError);

      // 4. Smuggled networkMode: 'restricted' must fail-closed
      await expect(
        adapter.runTask({
          taskId: 'blocked-net-test',
          workspacePath: '/workspace',
          prompt: 'noop',
          networkMode: 'restricted',
        } as unknown as Parameters<SandboxedCodingRuntimeAdapter['runTask']>[0]),
      ).rejects.toMatchObject({
        name: 'OpcError',
        code: 'FORBIDDEN',
      });

      expect(await listManagedContainersByPrefix(containerPrefix)).toBe('');
    } finally {
      if (prevOpenAi === undefined) {
        delete process.env.OPENAI_API_KEY;
      } else {
        process.env.OPENAI_API_KEY = prevOpenAi;
      }
      if (prevDbUrl === undefined) {
        delete process.env.DATABASE_URL;
      } else {
        process.env.DATABASE_URL = prevDbUrl;
      }
    }
  }, 25_000);

  it('enforces Docker networkMode=none egress blocking inside coding runtime', async () => {
    const containerPrefix = `opc-sbx-gw3-${randomUUID().slice(0, 6)}-`;
    const sandboxRunner = new DockerSandboxRunner({ containerNamePrefix: containerPrefix });
    const adapter = new SandboxedCodingRuntimeAdapter({ sandboxRunner });

    const res = await adapter.runSandboxedBuild({
      taskId: `egress-${randomUUID().slice(0, 8)}`,
      workspacePath: '/workspace',
      prompt: 'Attempt network egress',
      clientRequestKey: `egress-${randomUUID()}`,
      outputFilePaths: ['receipt.json'],
      command: [
        'python3',
        '-c',
        [
          'import json, socket, sys',
          "with open('/input/task.json', 'r', encoding='utf-8') as f:",
          '  task = json.load(f)',
          'try:',
          "  s = socket.create_connection(('1.1.1.1', 53), timeout=1)",
          '  s.close()',
          "  sys.stderr.write('EGRESS_SUCCEEDED')",
          '  sys.exit(0)',
          'except OSError as exc:',
          '  print(f"egress_blocked:{exc}")',
          "  with open('/output/receipt.json', 'w', encoding='utf-8') as out:",
          "    json.dump({'status': 'completed', 'clientRequestKey': task['clientRequestKey'], 'summary': 'network blocked as expected'}, out)",
        ].join('\n'),
      ],
    });

    expect(res.result.status).toBe('completed');
    expect(res.stdout).toContain('egress_blocked:');
    expect(res.stderr).not.toContain('EGRESS_SUCCEEDED');
    expect(await listManagedContainersByPrefix(containerPrefix)).toBe('');
  }, 20_000);

  it('returns status=unknown without retry on timeout, UNKNOWN_EXTERNAL_EFFECT, missing receipt, or mismatched clientRequestKey (RCX-04)', async () => {
    const containerPrefix = `opc-sbx-gw4-${randomUUID().slice(0, 6)}-`;
    const realRunner = new DockerSandboxRunner({ containerNamePrefix: containerPrefix });
    const realSpy = vi.spyOn(realRunner, 'run');
    const adapter = new SandboxedCodingRuntimeAdapter({ sandboxRunner: realRunner });

    // A. Missing receipt.json despite exitCode 0 -> unknown, called once
    realSpy.mockClear();
    const missingReceipt = await adapter.runTask({
      taskId: `missing-rcpt-${randomUUID().slice(0, 8)}`,
      workspacePath: '/workspace',
      prompt: 'Exit 0 without receipt',
      command: ['python3', '-c', 'print("done without receipt")'],
      outputFilePaths: ['receipt.json'],
    });
    expect(missingReceipt.status).toBe('unknown');
    expect(realSpy).toHaveBeenCalledTimes(1);

    // B. Mismatched clientRequestKey in receipt.json -> unknown, called once
    realSpy.mockClear();
    const mismatchedReceipt = await adapter.runTask({
      taskId: `mismatch-rcpt-${randomUUID().slice(0, 8)}`,
      workspacePath: '/workspace',
      prompt: 'Wrong clientRequestKey',
      metadata: { client_request_key: 'expected-key-123' },
      outputFilePaths: ['receipt.json'],
      command: [
        'python3',
        '-c',
        "import json; open('/output/receipt.json','w').write(json.dumps({'status':'completed','clientRequestKey':'wrong-key-999','summary':'bad'}))",
      ],
    });
    expect(mismatchedReceipt.status).toBe('unknown');
    expect(realSpy).toHaveBeenCalledTimes(1);

    // C. Real container timeout -> unknown, called once, zero orphan containers
    realSpy.mockClear();
    const timedOut = await adapter.runTask({
      taskId: `timeout-${randomUUID().slice(0, 8)}`,
      workspacePath: '/workspace',
      prompt: 'Infinite loop',
      timeoutMs: 800,
      outputFilePaths: ['receipt.json'],
      command: ['python3', '-c', 'import time\nwhile True:\n  time.sleep(0.1)'],
    });
    expect(timedOut.status).toBe('unknown');
    expect(timedOut.exitCode).toBeNull();
    expect(realSpy).toHaveBeenCalledTimes(1);
    expect(await listManagedContainersByPrefix(containerPrefix)).toBe('');

    // D. SandboxRunnerPort throws UNKNOWN_EXTERNAL_EFFECT -> unknown, never retried
    const stubRunner: SandboxRunnerPort = {
      run: vi.fn(async () => {
        throw new OpcError('UNKNOWN_EXTERNAL_EFFECT', 'Docker daemon connection lost mid-run');
      }),
    };
    const stubAdapter = new SandboxedCodingRuntimeAdapter({ sandboxRunner: stubRunner });
    const lostEffect = await stubAdapter.runTask({
      taskId: 'lost-effect-1',
      workspacePath: '/workspace',
      prompt: 'Should become unknown without retry',
      metadata: { client_request_key: 'req-lost-1' },
    });
    expect(lostEffect.status).toBe('unknown');
    expect(stubRunner.run).toHaveBeenCalledTimes(1);
  }, 30_000);

  it('supports ManagedMcpGateway hasTool, atomic replaceTool, and immediate unregisterTool revocation', async () => {
    const gateway = new ManagedMcpGateway();
    expect(gateway.hasTool('text.dedupe_lines')).toBe(true);
    expect(gateway.hasTool('custom.promoted')).toBe(false);

    gateway.replaceTool({
      name: 'custom.promoted',
      description: 'Version 1',
      inputSchema: z.object({ value: z.string() }).strict(),
      sideEffect: 'read',
      riskTier: 'T0',
      defaultCostMicroUsd: nonNegativeMicroUsd(0n),
      execute: ({ value }) => ({ out: `v1:${value}` }),
    });
    expect(gateway.hasTool('custom.promoted')).toBe(true);

    const v1 = await gateway.callTool({
      callId: 'call-v1',
      toolName: 'custom.promoted',
      arguments: { value: 'hello' },
    });
    expect(v1.output).toEqual({ out: 'v1:hello' });

    // Invalid replaceTool (timeoutMs <= 0) must not clobber existing registration
    expect(() =>
      gateway.replaceTool({
        name: 'custom.promoted',
        description: 'Broken v2',
        inputSchema: z.object({ value: z.string() }).strict(),
        sideEffect: 'read',
        timeoutMs: 0,
        execute: ({ value }) => ({ out: `broken:${value}` }),
      }),
    ).toThrowError(OpcError);
    expect(gateway.hasTool('custom.promoted')).toBe(true);

    // Valid replaceTool upgrades tool cleanly
    gateway.replaceTool({
      name: 'custom.promoted',
      description: 'Version 2',
      inputSchema: z.object({ value: z.string() }).strict(),
      sideEffect: 'read',
      riskTier: 'T0',
      defaultCostMicroUsd: nonNegativeMicroUsd(0n),
      execute: ({ value }) => ({ out: `v2:${value}` }),
    });
    const v2 = await gateway.callTool({
      callId: 'call-v2',
      toolName: 'custom.promoted',
      arguments: { value: 'hello' },
    });
    expect(v2.output).toEqual({ out: 'v2:hello' });

    // Instant revocation via unregisterTool
    expect(gateway.unregisterTool('custom.promoted')).toBe(true);
    expect(gateway.unregisterTool('custom.promoted')).toBe(false);
    expect(gateway.hasTool('custom.promoted')).toBe(false);

    await expect(
      gateway.callTool({
        callId: 'call-after-revoke',
        toolName: 'custom.promoted',
        arguments: { value: 'hello' },
      }),
    ).rejects.toMatchObject({
      name: 'OpcError',
      code: 'NOT_FOUND_OR_FORBIDDEN',
    });

    // Leading/trailing whitespace in tool.name must throw VALIDATION_ERROR on registerTool & replaceTool
    for (const badName of [' custom.spaced', 'custom.spaced ', '   ']) {
      expect(() =>
        gateway.registerTool({
          name: badName,
          description: 'Invalid whitespace',
          inputSchema: z.object({ value: z.string() }).strict(),
          sideEffect: 'read',
          execute: () => ({ ok: true }),
        }),
      ).toThrowError(OpcError);

      expect(() =>
        gateway.replaceTool({
          name: badName,
          description: 'Invalid whitespace',
          inputSchema: z.object({ value: z.string() }).strict(),
          sideEffect: 'read',
          execute: () => ({ ok: true }),
        }),
      ).toThrowError(OpcError);
    }

    // createPromotedSandboxedMcpTool throws UNKNOWN_EXTERNAL_EFFECT when exitCode === null even if timedOut === false
    const tempStoreDir = await mkdtemp(join(tmpdir(), 'opc-mcp-null-exit-'));
    try {
      const store = new LocalArtifactStore(tempStoreDir);
      const receipt = await store.writeContent({
        companyId: randomUUID(),
        logicalId: 'tools/null-exit.py',
        bytes: 'print("ok")\n',
      });
      const nullExitRunner: SandboxRunnerPort = {
        run: vi.fn(async (req) => ({
          runId: req.runId,
          exitCode: null,
          stdout: '',
          stderr: 'killed by signal',
          timedOut: false,
          durationMs: 12,
          outputs: {},
        })),
      };
      gateway.replaceTool(
        createPromotedSandboxedMcpTool({
          toolName: 'custom.null_exit',
          description: 'Null exit check',
          scriptStorageRef: receipt.storageRef,
          scriptContentHash: receipt.contentHash,
          artifactStore: store,
          sandboxRunner: nullExitRunner,
        }),
      );
      await expect(
        gateway.callTool({
          callId: 'call-null-exit',
          toolName: 'custom.null_exit',
          arguments: { datasetId: 'D1', items: [] },
        }),
      ).rejects.toMatchObject({
        name: 'OpcError',
        code: 'UNKNOWN_EXTERNAL_EFFECT',
      });
    } finally {
      await rm(tempStoreDir, { recursive: true, force: true });
    }
  });
});

describe('SandboxedCodingRuntimeAdapter fast stub-runner negative security guards', () => {
  it('rejects host/bridge networkMode, OPC_MODEL_API_KEY in req.env, and non-allowlisted env keys, and leaks zero host process.env secrets into stub req.env', async () => {
    const capturedRequests: Array<Parameters<SandboxRunnerPort['run']>[0]> = [];
    const stubRunner: SandboxRunnerPort = {
      run: vi.fn(async (req) => {
        capturedRequests.push(req);
        const taskJson = JSON.parse(String(req.inputFiles?.['task.json'] ?? '{}')) as {
          readonly clientRequestKey?: string;
        };
        return {
          runId: req.runId,
          exitCode: 0,
          stdout: 'ok',
          stderr: '',
          timedOut: false,
          durationMs: 1,
          outputs: {
            'receipt.json': JSON.stringify({
              status: 'completed',
              clientRequestKey: taskJson.clientRequestKey ?? 'unknown',
              summary: 'stub-ok',
            }),
          },
        };
      }),
    };

    const adapter = new SandboxedCodingRuntimeAdapter({
      sandboxRunner: stubRunner,
      // Explicitly include OPC_MODEL_API_KEY in allowedEnvKeys to prove the secret denylist
      // overrides the allowlist rather than being masked by an allowlist rejection.
      allowedEnvKeys: ['PUBLIC_FLAG', 'OPC_MODEL_API_KEY'],
    });

    // 1. Reject smuggled networkMode: 'host' and 'bridge' fail-closed before invoking runner
    for (const badNetworkMode of ['host', 'bridge']) {
      await expect(
        adapter.runTask({
          taskId: `net-${badNetworkMode}`,
          workspacePath: '/workspace',
          prompt: 'noop',
          networkMode: badNetworkMode,
        } as unknown as Parameters<SandboxedCodingRuntimeAdapter['runTask']>[0]),
      ).rejects.toMatchObject({
        name: 'OpcError',
        code: 'FORBIDDEN',
        message: expect.stringMatching(/strictly enforces networkMode="none"/),
      });
    }

    // 2. Reject OPC_MODEL_API_KEY via secret denylist even though it is present in allowedEnvKeys
    await expect(
      adapter.runTask({
        taskId: 'blocked-opc-model-key',
        workspacePath: '/workspace',
        prompt: 'noop',
        env: { OPC_MODEL_API_KEY: 'sk-must-never-pass' },
      }),
    ).rejects.toMatchObject({
      name: 'OpcError',
      code: 'FORBIDDEN',
      message: expect.stringMatching(
        /^Refusing secret-like environment variable in coding sandbox: OPC_MODEL_API_KEY$/,
      ),
    });

    // 3. Reject non-allowlisted key specifically via allowlist guard
    await expect(
      adapter.runTask({
        taskId: 'blocked-non-allowlist-key',
        workspacePath: '/workspace',
        prompt: 'noop',
        env: { PUBLIC_FLAG: 'ok', UNLISTED_VAR: 'nope' },
      }),
    ).rejects.toMatchObject({
      name: 'OpcError',
      code: 'FORBIDDEN',
      message: expect.stringMatching(
        /^Environment variable "UNLISTED_VAR" is not permitted by coding sandbox allowlist$/,
      ),
    });

    expect(stubRunner.run).not.toHaveBeenCalled();

    // 4. Prove zero host process.env secrets leak into stub req.env
    const canaryKeys = [
      'OPENAI_API_KEY',
      'OPC_MODEL_API_KEY',
      'DATABASE_URL',
      'OPC_API_TOKEN',
      'AWS_SECRET_ACCESS_KEY',
    ] as const;
    const saved = new Map<string, string | undefined>();
    for (const key of canaryKeys) {
      saved.set(key, process.env[key]);
      process.env[key] = `host-canary-${key}`;
    }

    try {
      const res = await adapter.runTask({
        taskId: 'clean-stub-env',
        workspacePath: '/workspace',
        prompt: 'allowlisted env only',
        env: { PUBLIC_FLAG: 'safe-123' },
        metadata: { client_request_key: 'stub-clean-key-1' },
      });
      expect(res.status).toBe('completed');
      expect(capturedRequests).toHaveLength(1);
      const sentReq = capturedRequests[0]!;
      expect(sentReq.networkMode).toBe('none');
      expect(sentReq.env).toEqual({ PUBLIC_FLAG: 'safe-123' });
      const serializedEnv = JSON.stringify(sentReq.env ?? {});
      for (const secretKey of canaryKeys) {
        expect(sentReq.env?.[secretKey]).toBeUndefined();
        expect(serializedEnv).not.toContain(`host-canary-${secretKey}`);
      }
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
});
