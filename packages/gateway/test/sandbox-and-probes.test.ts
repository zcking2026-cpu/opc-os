import { EventEmitter } from 'node:events';
import { existsSync, writeFileSync } from 'node:fs';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { createServer, request as httpRequest } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { OpcError } from '@opc/shared';

const childProcessMocks = vi.hoisted(() => ({
  spawn: vi.fn(),
  execFileCustom: vi.fn(),
}));

vi.mock('node:child_process', async () => {
  const actual = await vi.importActual<typeof import('node:child_process')>('node:child_process');
  const { promisify } = await import('node:util');
  const mockedExecFile = Object.assign(
    vi.fn((...args: unknown[]) => {
      const cb = args[args.length - 1];
      if (typeof cb === 'function') {
        void childProcessMocks.execFileCustom(args[0], args[1], args[2]).then(
          (res: { stdout: string; stderr: string }) => cb(null, res.stdout, res.stderr),
          (err: unknown) => cb(err),
        );
      }
    }),
    {
      [promisify.custom]: childProcessMocks.execFileCustom,
    },
  );
  return {
    ...actual,
    spawn: childProcessMocks.spawn,
    execFile: mockedExecFile,
  };
});

import {
  CodexProbeMeteredProxy,
  DEFAULT_CODEX_SANDBOX_IMAGE,
  DockerSandboxRunner,
  IncrementalSseUsageTracker,
  LIVE_CODEX_PROBE_HARD_LIMITS,
  StreamingSecretRedactor,
  buildHardenedCodexDockerArgs,
  buildPhase0CliSummary,
  classifyCodexLifecycleCapabilities,
  deriveCancelOutcome,
  deriveResumeAndCheckpointOutcome,
  deriveUsageClassificationInputs,
  evaluateIsolationPreflight,
  formatPhase0ProbeReportMarkdown,
  inspectPostCancelMarker,
  parseCodexJsonlEvents,
  parseUpstreamUsageFromBody,
  readContainedWorkspaceFile,
  resolveCliReportPath,
  resolveLiveCodexProbeConfig,
  runCodingCliProbe,
  runHardenedCodexContainer,
  runLiveCodexProbe,
  runModelProbe,
  type CodexProbeDockerResult,
  type HardenedCodexContainerRunRequest,
  type Phase0ProbeReport,
  type SpawnedCodexResult,
} from '../src/index.js';

function extractOutputHostDir(dockerArgs: readonly string[]): string {
  for (let i = 0; i < dockerArgs.length - 1; i += 1) {
    if (dockerArgs[i] === '-v') {
      const mountSpec = dockerArgs[i + 1];
      if (mountSpec && mountSpec.endsWith(':/output:rw')) {
        return mountSpec.slice(0, -':/output:rw'.length);
      }
    }
  }
  throw new Error('Could not find :/output:rw mount in docker args');
}

function createFakeChildProcess(): EventEmitter & {
  stdout: EventEmitter;
  stderr: EventEmitter;
  kill: ReturnType<typeof vi.fn>;
} {
  const child = new EventEmitter() as EventEmitter & {
    stdout: EventEmitter;
    stderr: EventEmitter;
    kill: ReturnType<typeof vi.fn>;
  };
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.kill = vi.fn();
  return child;
}

describe('DockerSandboxRunner validation & abort guards', () => {
  const runner = new DockerSandboxRunner();

  it('rejects invalid runId, image, command, timeoutMs, resource limits, and env keys/values', async () => {
    await expect(
      runner.run({
        runId: '../bad id!',
        networkMode: 'none',
        timeoutMs: 1_000,
        command: ['echo', 'hi'],
      }),
    ).rejects.toMatchObject({ name: 'OpcError', code: 'VALIDATION_ERROR' });

    await expect(
      runner.run({
        runId: 'valid-run-1',
        image: '--privileged alpine',
        networkMode: 'none',
        timeoutMs: 1_000,
        command: ['echo', 'hi'],
      }),
    ).rejects.toMatchObject({ name: 'OpcError', code: 'VALIDATION_ERROR' });

    await expect(
      runner.run({
        runId: 'valid-run-2',
        networkMode: 'none',
        timeoutMs: 0,
        command: ['echo', 'hi'],
      }),
    ).rejects.toMatchObject({ name: 'OpcError', code: 'VALIDATION_ERROR' });

    await expect(
      runner.run({
        runId: 'valid-run-3',
        networkMode: 'none',
        timeoutMs: 1_000,
        command: [],
      }),
    ).rejects.toMatchObject({ name: 'OpcError', code: 'VALIDATION_ERROR' });

    await expect(
      runner.run({
        runId: 'valid-run-4',
        networkMode: 'none',
        timeoutMs: 1_000,
        env: { 'BAD-KEY': 'val' },
        command: ['echo', 'hi'],
      }),
    ).rejects.toMatchObject({ name: 'OpcError', code: 'VALIDATION_ERROR' });

    await expect(
      runner.run({
        runId: 'valid-run-5',
        networkMode: 'none',
        timeoutMs: 1_000,
        env: { GOOD_KEY: 'line1\nline2' },
        command: ['echo', 'hi'],
      }),
    ).rejects.toMatchObject({ name: 'OpcError', code: 'VALIDATION_ERROR' });
  });

  it('throws AbortError immediately if signal is already aborted', async () => {
    const controller = new AbortController();
    controller.abort('cancelled by caller');

    let caught: unknown;
    try {
      await runner.run({
        runId: 'aborted-before-start',
        networkMode: 'none',
        timeoutMs: 1_000,
        command: ['python3', '-c', 'print(1)'],
        signal: controller.signal,
      });
    } catch (error: unknown) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(Error);
    expect((caught as Error).name).toBe('AbortError');
    expect(caught).not.toBeInstanceOf(OpcError);
  });

  it('rejects NTFS alternate data streams, colons, trailing dots/spaces, and DOS reserved device names', async () => {
    const forbiddenPaths = [
      'data.txt:Zone.Identifier',
      'sub/c:foo',
      'C:foo.txt',
      'foo.',
      'foo ',
      'sub/dir./file.txt',
      'sub/dir /file.txt',
      'con',
      'CON',
      'nul',
      'prn',
      'sub/aux.txt',
      'COM1',
      'com9.json',
      'LPT1',
      'lpt9.tar.gz',
    ];

    for (const badPath of forbiddenPaths) {
      await expect(
        runner.run({
          runId: 'invalid-win-path-in',
          networkMode: 'none',
          timeoutMs: 1_000,
          inputFiles: { [badPath]: 'payload' },
          command: ['echo', 'hi'],
        }),
      ).rejects.toMatchObject({ name: 'OpcError', code: 'VALIDATION_ERROR' });

      await expect(
        runner.run({
          runId: 'invalid-win-path-out',
          networkMode: 'none',
          timeoutMs: 1_000,
          outputFilePaths: [badPath],
          command: ['echo', 'hi'],
        }),
      ).rejects.toMatchObject({ name: 'OpcError', code: 'VALIDATION_ERROR' });
    }
  });
});

describe('DockerSandboxRunner container removal ordering & timeout output isolation', () => {
  beforeEach(() => {
    childProcessMocks.spawn.mockReset();
    childProcessMocks.execFileCustom.mockReset();
  });

  it('awaits container removal after SIGKILL timeout fallback and skips /output readback', async () => {
    const events: string[] = [];
    let rmCompleted = false;

    childProcessMocks.spawn.mockImplementation((_bin: string, args: string[]) => {
      events.push('spawn');
      const outputDir = extractOutputHostDir(args);
      writeFileSync(join(outputDir, 'result.txt'), 'partial-torn-output', 'utf8');

      const child = createFakeChildProcess();
      child.kill.mockImplementation((sig: string) => {
        events.push(`kill:${sig}`);
        queueMicrotask(() => child.emit('close', null));
      });
      return child;
    });

    childProcessMocks.execFileCustom.mockImplementation(async (_bin: string, args: string[]) => {
      const subcommand = args[0];
      if (subcommand === 'rm') {
        events.push('rm-start');
        await new Promise((resolveDelay) => setTimeout(resolveDelay, 650));
        rmCompleted = true;
        events.push('rm-done');
        return { stdout: '', stderr: '' };
      }
      if (subcommand === 'ps') {
        events.push('ps');
        return { stdout: '', stderr: '' };
      }
      return { stdout: '', stderr: '' };
    });

    const runner = new DockerSandboxRunner();
    const result = await runner.run({
      runId: 'sigkill-order-test',
      networkMode: 'none',
      timeoutMs: 30,
      outputFilePaths: ['result.txt'],
      command: ['python3', '-c', 'while True: pass'],
    });

    expect(result.timedOut).toBe(true);
    expect(result.exitCode).toBeNull();
    expect(result.outputs).toEqual({});
    expect(rmCompleted).toBe(true);
    expect(events).toContain('kill:SIGKILL');
    expect(events.indexOf('rm-done')).toBeLessThan(events.indexOf('ps'));
  }, 5_000);

  it('confirms container removal before reading /output on normal exit', async () => {
    let outputDirCaptured = '';

    childProcessMocks.spawn.mockImplementation((_bin: string, args: string[]) => {
      outputDirCaptured = extractOutputHostDir(args);
      writeFileSync(join(outputDirCaptured, 'result.txt'), 'before-removal-check', 'utf8');

      const child = createFakeChildProcess();
      queueMicrotask(() => child.emit('close', 0));
      return child;
    });

    childProcessMocks.execFileCustom.mockImplementation(async (_bin: string, args: string[]) => {
      if (args[0] === 'ps') {
        await new Promise((resolveDelay) => setTimeout(resolveDelay, 20));
        writeFileSync(join(outputDirCaptured, 'result.txt'), 'after-removal-confirmed', 'utf8');
        return { stdout: '', stderr: '' };
      }
      return { stdout: '', stderr: '' };
    });

    const runner = new DockerSandboxRunner();
    const result = await runner.run({
      runId: 'normal-order-test',
      networkMode: 'none',
      timeoutMs: 5_000,
      outputFilePaths: ['result.txt'],
      command: ['python3', '-c', 'print("ok")'],
    });

    expect(result.timedOut).toBe(false);
    expect(result.exitCode).toBe(0);
    expect(result.outputs['result.txt']).toBe('after-removal-confirmed');
  });
});

describe('runModelProbe offline safety & live stream validation', () => {
  const trackedEnvKeys = [
    'OPC_PROBE_ALLOW_LIVE_MODEL',
    'OPC_MODEL_BASE_URL',
    'OPC_OPENAI_BASE_URL',
    'OPC_MODEL_DEFAULT',
    'OPC_OPENAI_MODEL',
    'OPC_MODEL_API_KEY',
    'OPC_OPENAI_API_KEY',
    'OPENAI_API_KEY',
  ] as const;
  const originalEnv = Object.fromEntries(trackedEnvKeys.map((key) => [key, process.env[key]])) as Record<
    (typeof trackedEnvKeys)[number],
    string | undefined
  >;

  afterEach(() => {
    for (const key of trackedEnvKeys) {
      const value = originalEnv[key];
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
    vi.restoreAllMocks();
  });

  it('returns SKIPPED_NO_LIVE_AUTH with zero fetch calls when OPC_PROBE_ALLOW_LIVE_MODEL is not 1', async () => {
    process.env.OPC_PROBE_ALLOW_LIVE_MODEL = '0';
    process.env.OPC_MODEL_API_KEY = 'sk-model-canary-never-sent';
    process.env.OPC_OPENAI_API_KEY = 'sk-canary-never-sent';
    const fetchSpy = vi.spyOn(globalThis, 'fetch');

    const result = await runModelProbe({ allowLivePaidModel: true });

    expect(result.status).toBe('SKIPPED_NO_LIVE_AUTH');
    expect(result.allowLiveFlagSet).toBe(false);
    expect(result.reason).toContain('OPC_PROBE_ALLOW_LIVE_MODEL');
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('reports accurate caller-disabled reason when allowLivePaidModel is false even with env=1', async () => {
    process.env.OPC_PROBE_ALLOW_LIVE_MODEL = '1';
    process.env.OPC_OPENAI_API_KEY = 'sk-canary-never-sent';
    const fetchSpy = vi.spyOn(globalThis, 'fetch');

    const result = await runModelProbe({ allowLivePaidModel: false });

    expect(result.status).toBe('SKIPPED_NO_LIVE_AUTH');
    expect(result.allowLiveFlagSet).toBe(false);
    expect(result.reason).toContain('allowLivePaidModel: false');
    expect(result.reason).not.toContain('is not set to "1"');
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('returns SKIPPED_NO_LIVE_AUTH when OPC_PROBE_ALLOW_LIVE_MODEL=1 but credentials are empty', async () => {
    process.env.OPC_PROBE_ALLOW_LIVE_MODEL = '1';
    delete process.env.OPC_MODEL_API_KEY;
    delete process.env.OPC_OPENAI_API_KEY;
    delete process.env.OPENAI_API_KEY;
    const fetchSpy = vi.spyOn(globalThis, 'fetch');

    const result = await runModelProbe();

    expect(result.status).toBe('SKIPPED_NO_LIVE_AUTH');
    expect(result.allowLiveFlagSet).toBe(true);
    expect(result.credentialsPresent).toBe(false);
    expect(result.reason).toContain('OPC_MODEL_API_KEY / OPC_OPENAI_API_KEY / OPENAI_API_KEY');
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('prefers OPC_MODEL_BASE_URL, OPC_MODEL_DEFAULT, and OPC_MODEL_API_KEY over OPC_OPENAI_* when opted in', async () => {
    process.env.OPC_PROBE_ALLOW_LIVE_MODEL = '1';
    process.env.OPC_MODEL_BASE_URL = 'https://model.example.test/v1/';
    process.env.OPC_OPENAI_BASE_URL = 'https://openai-fallback.example.test/v1';
    process.env.OPC_MODEL_DEFAULT = 'preferred-model';
    process.env.OPC_OPENAI_MODEL = 'fallback-model';
    process.env.OPC_MODEL_API_KEY = 'sk-preferred-model-key';
    process.env.OPC_OPENAI_API_KEY = 'sk-fallback-openai-key';

    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(
        'data: {"choices":[{"delta":{"content":"OK"}}]}\n\ndata: {"choices":[],"usage":{"prompt_tokens":5,"completion_tokens":1}}\n\ndata: [DONE]\n',
        { status: 200 },
      ),
    );

    const result = await runModelProbe();

    expect(result.status).toBe('PASSED');
    expect(result.baseUrl).toBe('https://model.example.test/v1');
    expect(result.model).toBe('preferred-model');
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const [url, init] = fetchSpy.mock.calls[0]!;
    expect(url).toBe('https://model.example.test/v1/chat/completions');
    expect((init?.headers as Record<string, string>)['authorization']).toBe(
      'Bearer sk-preferred-model-key',
    );
    expect(JSON.parse(init?.body as string)).toMatchObject({ model: 'preferred-model' });
  });

  it('falls back to OPC_OPENAI_BASE_URL, OPC_OPENAI_MODEL, and OPC_OPENAI_API_KEY when OPC_MODEL_* are unset', async () => {
    process.env.OPC_PROBE_ALLOW_LIVE_MODEL = '1';
    delete process.env.OPC_MODEL_BASE_URL;
    delete process.env.OPC_MODEL_DEFAULT;
    delete process.env.OPC_MODEL_API_KEY;
    process.env.OPC_OPENAI_BASE_URL = 'https://openai-fallback.example.test/v1';
    process.env.OPC_OPENAI_MODEL = 'fallback-model';
    process.env.OPC_OPENAI_API_KEY = 'sk-fallback-openai-key';

    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(
        'data: {"choices":[{"delta":{"content":"OK"}}]}\n\ndata: {"choices":[],"usage":{"prompt_tokens":6,"completion_tokens":1}}\n\ndata: [DONE]\n',
        { status: 200 },
      ),
    );

    const result = await runModelProbe();

    expect(result.status).toBe('PASSED');
    expect(result.baseUrl).toBe('https://openai-fallback.example.test/v1');
    expect(result.model).toBe('fallback-model');
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const [url, init] = fetchSpy.mock.calls[0]!;
    expect(url).toBe('https://openai-fallback.example.test/v1/chat/completions');
    expect((init?.headers as Record<string, string>)['authorization']).toBe(
      'Bearer sk-fallback-openai-key',
    );
    expect(JSON.parse(init?.body as string)).toMatchObject({ model: 'fallback-model' });
  });

  it('returns FAILED when HTTP 200 SSE stream contains an error payload', async () => {
    process.env.OPC_PROBE_ALLOW_LIVE_MODEL = '1';
    process.env.OPC_OPENAI_API_KEY = 'sk-test-key';
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(
        'data: {"error":{"message":"insufficient_quota","type":"insufficient_quota"}}\n\ndata: [DONE]\n',
        { status: 200 },
      ),
    );

    const result = await runModelProbe();

    expect(result.status).toBe('FAILED');
    expect(result.reason).toContain('insufficient_quota');
  });

  it('returns FAILED when streamed assistant content is empty', async () => {
    process.env.OPC_PROBE_ALLOW_LIVE_MODEL = '1';
    process.env.OPC_OPENAI_API_KEY = 'sk-test-key';
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(
        'data: {"choices":[{"delta":{"content":""}}]}\n\ndata: {"choices":[],"usage":{"prompt_tokens":8,"completion_tokens":0}}\n\ndata: [DONE]\n',
        { status: 200 },
      ),
    );

    const result = await runModelProbe();

    expect(result.status).toBe('FAILED');
    expect(result.reason).toContain('empty');
  });

  it('returns FAILED when stream omits token usage telemetry', async () => {
    process.env.OPC_PROBE_ALLOW_LIVE_MODEL = '1';
    process.env.OPC_OPENAI_API_KEY = 'sk-test-key';
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(
        'data: {"choices":[{"delta":{"content":"OK"}}]}\n\ndata: [DONE]\n',
        { status: 200 },
      ),
    );

    const result = await runModelProbe();

    expect(result.status).toBe('FAILED');
    expect(result.reason).toContain('usage telemetry');
    expect(result.responsePreview).toBe('OK');
  });

  it('returns PASSED only when non-empty content and usage telemetry are both verified', async () => {
    process.env.OPC_PROBE_ALLOW_LIVE_MODEL = '1';
    process.env.OPC_OPENAI_API_KEY = 'sk-test-key';

    const encoder = new TextEncoder();
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode('data: {"choices":[{"delta":{"con'));
        controller.enqueue(
          encoder.encode(
            'tent":"OK"}}]}\n\ndata: {"choices":[],"usage":{"prompt_tokens":12,"completion_tokens":1}}\n\ndata: [DONE]\n',
          ),
        );
        controller.close();
      },
    });
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(stream, { status: 200 }));

    const result = await runModelProbe();

    expect(result.status).toBe('PASSED');
    expect(result.inputTokens).toBe(12);
    expect(result.outputTokens).toBe(1);
    expect(result.responsePreview).toBe('OK');
  });

  it('returns PASSED when normal SSE chunks include "error": null', async () => {
    process.env.OPC_PROBE_ALLOW_LIVE_MODEL = '1';
    process.env.OPC_OPENAI_API_KEY = 'sk-test-key';
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(
        'data: {"choices":[{"delta":{"content":"OK"}}],"error":null}\n\ndata: {"choices":[],"error":null,"usage":{"prompt_tokens":10,"completion_tokens":1}}\n\ndata: [DONE]\n',
        { status: 200 },
      ),
    );

    const result = await runModelProbe();

    expect(result.status).toBe('PASSED');
    expect(result.inputTokens).toBe(10);
    expect(result.outputTokens).toBe(1);
    expect(result.responsePreview).toBe('OK');
  });

  it('does not throw TypeError when non-SSE JSON body has "error": null or primitive error value', async () => {
    process.env.OPC_PROBE_ALLOW_LIVE_MODEL = '1';
    process.env.OPC_OPENAI_API_KEY = 'sk-test-key';
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response('{"error":null}', { status: 200 }),
    );

    const nullErrResult = await runModelProbe();
    expect(nullErrResult.status).toBe('FAILED');
    expect(nullErrResult.reason).toContain('empty assistant content');

    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response('{"error":"upstream_overloaded"}', { status: 200 }),
    );

    const stringErrResult = await runModelProbe();
    expect(stringErrResult.status).toBe('FAILED');
    expect(stringErrResult.reason).toContain('upstream_overloaded');
  });
});

describe('formatPhase0ProbeReportMarkdown', () => {
  it('renders host, sandbox, coding CLI capability matrix, and model sections cleanly', () => {
    const sample: Phase0ProbeReport = {
      generatedAt: '2026-11-30T00:00:00.000Z',
      host: {
        osPlatform: 'win32',
        osRelease: '10.0.26100',
        osArch: 'x64',
        nodeVersion: 'v24.20.0',
        pnpmVersion: '10.34.9',
        dockerVersion: 'Docker version 29.8.2',
        postgresVersion: 'PostgreSQL 16.16',
        pgvectorVersion: '0.8.0',
        sandboxImage: 'python:3.11-alpine',
      },
      sandbox: {
        status: 'PASSED',
        image: 'python:3.11-alpine',
        totalDurationMs: 1234,
        orphanContainersRemaining: 0,
        checks: [
          {
            id: 'benign-exec',
            name: 'Benign execution',
            passed: true,
            durationMs: 400,
            detail: 'ok',
          },
        ],
      },
      codingCli: {
        status: 'PASSED',
        gitVersion: 'git version 2.56.0',
        gitWorktreeSupported: 'supported',
        durationMs: 50,
        runtimes: [
          {
            cli: 'codex',
            availability: 'not_installed',
            detail: 'not found',
            capabilities: {
              runtimeId: 'codex',
              lifecycle: {
                start: 'unknown',
                status: 'unknown',
                events: 'unknown',
                checkpoint: 'unknown',
                resume: 'unknown',
                cancel: 'unknown',
                artifacts: 'unknown',
                usage: 'unknown',
                health: 'unknown',
                cleanup: 'unknown',
              },
            },
          },
        ],
      },
      model: {
        status: 'SKIPPED_NO_LIVE_AUTH',
        provider: 'openai-compatible',
        model: 'gpt-4o-mini',
        baseUrl: 'https://api.openai.com/v1',
        allowLiveFlagSet: false,
        credentialsPresent: false,
        reason: 'Skipped: offline default',
        durationMs: 0,
      },
      reportMarkdownPath: 'docs/evidence/phase-0-probe-report.md',
    };

    const md = formatPhase0ProbeReportMarkdown(sample);
    expect(md).toContain('# Phase 0 Probe Evidence Report');
    expect(md).toContain('`SKIPPED_NO_LIVE_AUTH`');
    expect(md).toContain('`codex` | `not_installed`');
    expect(md).toContain('`benign-exec`');
  });
});

describe('runCodingCliProbe Docker Codex fallback & Q-04 lifecycle invariants', () => {
  const originalDockerImage = process.env.OPC_CODEX_SANDBOX_IMAGE;
  const originalDisableDocker = process.env.OPC_DISABLE_DOCKER;

  beforeEach(() => {
    childProcessMocks.execFileCustom.mockReset();
    delete process.env.OPC_CODEX_SANDBOX_IMAGE;
    delete process.env.OPC_DISABLE_DOCKER;
  });

  afterEach(() => {
    if (originalDockerImage === undefined) {
      delete process.env.OPC_CODEX_SANDBOX_IMAGE;
    } else {
      process.env.OPC_CODEX_SANDBOX_IMAGE = originalDockerImage;
    }
    if (originalDisableDocker === undefined) {
      delete process.env.OPC_DISABLE_DOCKER;
    } else {
      process.env.OPC_DISABLE_DOCKER = originalDisableDocker;
    }
    vi.restoreAllMocks();
  });

  it('detects Docker Codex image fallback when host codex is absent and keeps unprobed lifecycle ops unknown', async () => {
    const dockerCalls: Array<{ args: readonly string[]; timeout?: number }> = [];

    childProcessMocks.execFileCustom.mockImplementation(
      async (bin: string, args: readonly string[], options?: { timeout?: number }) => {
        if (bin === 'git' && args[0] === '--version') {
          return { stdout: 'git version 2.50.0\n', stderr: '' };
        }
        if (bin === 'git' && args.includes('worktree')) {
          return { stdout: 'worktree d:/Project/OPC\nHEAD abcdef\n', stderr: '' };
        }
        if (bin === 'where.exe' || bin === 'which') {
          throw Object.assign(new Error('not found'), { stderr: 'INFO: Could not find files.' });
        }
        if (bin === 'docker') {
          dockerCalls.push({
            args,
            ...(options?.timeout !== undefined ? { timeout: options.timeout } : {}),
          });
          if (args[0] === 'image' && args[1] === 'inspect') {
            return { stdout: '[{"Id":"sha256:codex"}]', stderr: '' };
          }
          if (args[0] === 'run') {
            return { stdout: 'codex-cli 0.172.0\n', stderr: '' };
          }
        }
        throw new Error(`Unexpected command: ${bin} ${args.join(' ')}`);
      },
    );

    const result = await runCodingCliProbe('d:/Project/OPC');
    const codex = result.runtimes.find((entry) => entry.cli === 'codex');
    const claude = result.runtimes.find((entry) => entry.cli === 'claude');

    expect(result.status).toBe('PASSED');
    expect(result.gitWorktreeSupported).toBe('supported');
    expect(codex).toEqual({
      cli: 'codex',
      availability: 'supported',
      version: 'codex-cli 0.172.0',
      executablePath: 'docker:opc-local/codex:0.172.0-linux-x64',
      detail: 'codex-cli 0.172.0 (docker image opc-local/codex:0.172.0-linux-x64; host PATH not_installed)',
      capabilities: {
        runtimeId: 'codex',
        runtimeVersion: 'codex-cli 0.172.0',
        lifecycle: {
          start: 'unknown',
          status: 'unknown',
          events: 'unknown',
          checkpoint: 'unknown',
          resume: 'unknown',
          cancel: 'unknown',
          artifacts: 'unknown',
          usage: 'unknown',
          health: 'supported',
          cleanup: 'unknown',
        },
      },
    });
    expect(claude?.availability).toBe('not_installed');
    expect(dockerCalls).toEqual([
      {
        args: ['image', 'inspect', 'opc-local/codex:0.172.0-linux-x64'],
        timeout: 5_000,
      },
      {
        args: [
          'run',
          '--rm',
          '--network=none',
          '--read-only',
          '--entrypoint',
          'codex',
          'opc-local/codex:0.172.0-linux-x64',
          '--version',
        ],
        timeout: 8_000,
      },
    ]);
  });

  it('reports not_installed when both host binary and Docker image are absent', async () => {
    childProcessMocks.execFileCustom.mockImplementation(async (bin: string, args: readonly string[]) => {
      if (bin === 'git' && args[0] === '--version') {
        return { stdout: 'git version 2.50.0\n', stderr: '' };
      }
      if (bin === 'git' && args.includes('worktree')) {
        return { stdout: 'worktree d:/Project/OPC\n', stderr: '' };
      }
      if (bin === 'where.exe' || bin === 'which') {
        throw Object.assign(new Error('not found'), { stderr: 'not found' });
      }
      if (bin === 'docker' && args[0] === 'image' && args[1] === 'inspect') {
        throw Object.assign(new Error('No such image'), { stderr: 'Error: No such image' });
      }
      throw new Error(`Unexpected command: ${bin} ${args.join(' ')}`);
    });

    const result = await runCodingCliProbe('d:/Project/OPC');
    const codex = result.runtimes.find((entry) => entry.cli === 'codex');

    expect(codex?.availability).toBe('not_installed');
    expect(codex?.executablePath).toBeUndefined();
    expect(codex?.detail).toBe('codex binary not found on PATH');
  });

  it('skips Docker fallback when OPC_DISABLE_DOCKER is 1', async () => {
    process.env.OPC_DISABLE_DOCKER = '1';
    const dockerSpy = vi.fn();

    childProcessMocks.execFileCustom.mockImplementation(async (bin: string, args: readonly string[]) => {
      if (bin === 'git' && args[0] === '--version') {
        return { stdout: 'git version 2.50.0\n', stderr: '' };
      }
      if (bin === 'git' && args.includes('worktree')) {
        return { stdout: 'worktree d:/Project/OPC\n', stderr: '' };
      }
      if (bin === 'where.exe' || bin === 'which') {
        throw Object.assign(new Error('not found'), { stderr: 'not found' });
      }
      if (bin === 'docker') {
        dockerSpy(args);
      }
      throw new Error(`Unexpected command: ${bin} ${args.join(' ')}`);
    });

    const result = await runCodingCliProbe('d:/Project/OPC');
    const codex = result.runtimes.find((entry) => entry.cli === 'codex');

    expect(dockerSpy).not.toHaveBeenCalled();
    expect(codex?.availability).toBe('not_installed');
  });
});

describe('BLK-E04 live Codex probe opt-in gate, host-side metered proxy, and 3-state classifier', () => {
  it('remains strictly $0 disabled when OPC_PROBE_ALLOW_LIVE_CODEX is unset even if OPC_PROBE_ALLOW_LIVE_MODEL=1', () => {
    const res = resolveLiveCodexProbeConfig(
      {},
      {
        OPC_PROBE_ALLOW_LIVE_MODEL: '1',
        OPC_MODEL_BASE_URL: 'http://127.0.0.1:3425/v1',
        OPC_MODEL_API_KEY: 'sk-test-secret',
        OPC_CODEX_PROBE_SESSION_BUDGET_USD: '5.00',
        OPC_CODEX_PROBE_SUBPROBE_BUDGET_USD: '2.00',
      },
    );
    expect(res.enabled).toBe(false);

    const disabledByCaller = resolveLiveCodexProbeConfig(
      { allowLiveCodex: false },
      {
        OPC_PROBE_ALLOW_LIVE_CODEX: '1',
        OPC_MODEL_BASE_URL: 'http://127.0.0.1:3425/v1',
        OPC_MODEL_API_KEY: 'sk-test-secret',
        OPC_CODEX_PROBE_SESSION_BUDGET_USD: '5.00',
        OPC_CODEX_PROBE_SUBPROBE_BUDGET_USD: '2.00',
      },
    );
    expect(disabledByCaller.enabled).toBe(false);
  });

  it('fails closed on missing OPC_MODEL_BASE_URL, credentials, budget caps, cap overflow, or image flag smuggling', () => {
    const validEnv: Record<string, string> = {
      OPC_PROBE_ALLOW_LIVE_CODEX: '1',
      OPC_MODEL_BASE_URL: 'http://127.0.0.1:3425/v1',
      OPC_MODEL_API_KEY: 'sk-real-host-key',
      OPC_CODEX_PROBE_SESSION_BUDGET_USD: '5.00',
      OPC_CODEX_PROBE_SUBPROBE_BUDGET_USD: '2.00',
      OPC_CODEX_PROBE_MAX_REQUESTS: '20',
    };

    const resolved = resolveLiveCodexProbeConfig({}, validEnv);
    expect(resolved.enabled).toBe(true);
    if (resolved.enabled) {
      expect(resolved.sessionBudgetMicroUsd).toBe(5_000_000n);
      expect(resolved.subProbeBudgetMicroUsd).toBe(2_000_000n);
      expect(resolved.maxRequests).toBe(20);
      expect(resolved.providerInjectedInputTokens).toBe(
        LIVE_CODEX_PROBE_HARD_LIMITS.providerInjectedInputTokensMagpie,
      );
    }

    // Refuses silent fallback to public OpenAI when OPC_MODEL_BASE_URL is absent
    const { OPC_MODEL_BASE_URL: _dropBase, ...noBaseEnv } = validEnv;
    expect(() => resolveLiveCodexProbeConfig({}, noBaseEnv)).toThrow(/Refusing silent fallback/);

    // Rejects embedded URL userinfo & non-http protocol
    expect(() =>
      resolveLiveCodexProbeConfig({}, { ...validEnv, OPC_MODEL_BASE_URL: 'http://user:pw@127.0.0.1:3425/v1' }),
    ).toThrow(/userinfo/);
    expect(() =>
      resolveLiveCodexProbeConfig({}, { ...validEnv, OPC_MODEL_BASE_URL: 'file:///etc/passwd' }),
    ).toThrow(/http: or https:/);

    // Rejects missing API credentials
    const { OPC_MODEL_API_KEY: _dropKey, ...noKeyEnv } = validEnv;
    expect(() => resolveLiveCodexProbeConfig({}, noKeyEnv)).toThrow(/API credentials/);

    // Rejects missing or over-ceiling budget caps and maxRequests > 20
    const { OPC_CODEX_PROBE_SESSION_BUDGET_USD: _dropSess, ...noSessionBudget } = validEnv;
    expect(() => resolveLiveCodexProbeConfig({}, noSessionBudget)).toThrow(/SESSION_BUDGET_USD/);
    expect(() =>
      resolveLiveCodexProbeConfig({}, { ...validEnv, OPC_CODEX_PROBE_SESSION_BUDGET_USD: '5.01' }),
    ).toThrow(/\$5\.00/);
    expect(() =>
      resolveLiveCodexProbeConfig({}, { ...validEnv, OPC_CODEX_PROBE_SUBPROBE_BUDGET_USD: '2.01' }),
    ).toThrow(/\$2\.00/);
    expect(() =>
      resolveLiveCodexProbeConfig(
        {},
        {
          ...validEnv,
          OPC_CODEX_PROBE_SESSION_BUDGET_USD: '1.00',
          OPC_CODEX_PROBE_SUBPROBE_BUDGET_USD: '1.50',
        },
      ),
    ).toThrow(/cannot exceed session budget/);
    expect(() =>
      resolveLiveCodexProbeConfig({}, { ...validEnv, OPC_CODEX_PROBE_MAX_REQUESTS: '21' }),
    ).toThrow(/maxRequests/);

    // Rejects image CLI flag smuggling
    expect(() =>
      resolveLiveCodexProbeConfig({}, { ...validEnv, OPC_CODEX_SANDBOX_IMAGE: '--privileged' }),
    ).toThrow(/Invalid Codex sandbox image/);
  });

  it('enforces sentinel auth, single-endpoint path allowlist, host-side secret injection, worst-case reservation, and authoritative usage settlement', async () => {
    const upstreamCalls: Array<{ url: string; method: string; auth: string | undefined }> = [];
    const realSecret = 'sk-host-only-super-secret-value';

    const fakeFetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const headers = new Headers(init?.headers);
      upstreamCalls.push({
        url,
        method: init?.method ?? 'GET',
        auth: headers.get('authorization') ?? undefined,
      });

      if (url.endsWith('/models')) {
        return new Response(JSON.stringify({ data: [{ id: 'codex/gpt-6.2-sol' }] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (url.endsWith('/responses')) {
        const sse = [
          `event: response.completed\ndata: ${JSON.stringify({
            type: 'response.completed',
            response: {
              id: 'resp_1',
              status: 'completed',
              usage: { input_tokens: 5_500, output_tokens: 40 },
            },
          })}\n\n`,
        ].join('');
        return new Response(sse, {
          status: 200,
          headers: { 'content-type': 'text/event-stream' },
        });
      }
      return new Response(
        JSON.stringify({
          id: 'chat_1',
          choices: [{ message: { role: 'assistant', content: 'OK' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 1_000, completion_tokens: 20 },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    });

    const proxy = new CodexProbeMeteredProxy({
      upstreamBaseUrl: 'http://127.0.0.1:3425/v1',
      realApiKey: realSecret,
      defaultModel: 'codex/gpt-6.2-sol',
      sessionBudgetMicroUsd: 5_000_000n as never,
      subProbeBudgetMicroUsd: 2_000_000n as never,
      maxRequests: 4,
      listenHost: '127.0.0.1',
      fetchFn: fakeFetch,
    });

    const { port, sentinelToken } = await proxy.start();
    try {
      proxy.setActiveSubProbe('sp-unit-1');
      const base = `http://127.0.0.1:${port}`;

      // 1. Missing/wrong sentinel -> 401 (0 upstream calls)
      const unauth = await fetch(`${base}/v1/models`, {
        headers: { Authorization: 'Bearer wrong-token' },
      });
      expect(unauth.status).toBe(401);
      expect(upstreamCalls).toHaveLength(0);

      // 2. Disallowed path & query string -> 403 (0 upstream calls)
      const badPath = await fetch(`${base}/v1/files`, {
        headers: { Authorization: `Bearer ${sentinelToken}` },
      });
      expect(badPath.status).toBe(403);
      const badQuery = await fetch(`${base}/v1/models?extra=1`, {
        headers: { Authorization: `Bearer ${sentinelToken}` },
      });
      expect(badQuery.status).toBe(403);
      expect(upstreamCalls).toHaveLength(0);

      // 3. Allowed GET /v1/models -> injects host-side real key
      const modelsRes = await fetch(`${base}/v1/models`, {
        headers: { Authorization: `Bearer ${sentinelToken}` },
      });
      expect(modelsRes.status).toBe(200);
      expect(upstreamCalls[0]).toEqual({
        url: 'http://127.0.0.1:3425/v1/models',
        method: 'GET',
        auth: `Bearer ${realSecret}`,
      });

      // 4. Allowed POST /v1/responses (SSE) -> exact MicroUsd settlement
      const respRes = await fetch(`${base}/v1/responses`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${sentinelToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ model: 'codex/gpt-6.2-sol', input: 'hi' }),
      });
      expect(respRes.status).toBe(200);
      await respRes.text();

      // 5. Allowed POST /v1/chat/completions (JSON)
      const chatRes = await fetch(`${base}/v1/chat/completions`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${sentinelToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ model: 'codex/gpt-6.2-sol', messages: [] }),
      });
      expect(chatRes.status).toBe(200);
      await chatRes.text();

      // 6. Fourth request succeeds; fifth hits maxRequests=4 -> 429 before upstream
      const fourth = await fetch(`${base}/v1/models`, {
        headers: { Authorization: `Bearer ${sentinelToken}` },
      });
      expect(fourth.status).toBe(200);
      const fifth = await fetch(`${base}/v1/models`, {
        headers: { Authorization: `Bearer ${sentinelToken}` },
      });
      expect(fifth.status).toBe(429);
      expect(upstreamCalls).toHaveLength(4);

      const telemetry = proxy.getTelemetry();
      expect(telemetry.billingUnresolved).toBe(false);
      expect(telemetry.totalRequests).toBe(4);
      expect(telemetry.paidRequests).toBe(2);
      expect(telemetry.totalInputTokens).toBe(6_500);
      expect(telemetry.totalOutputTokens).toBe(60);
      // (5500*2 + 40*10) + (1000*2 + 20*10) = 11400 + 2200 = 13600 micro-USD
      expect(telemetry.settledMicroUsd).toBe('13600');
      expect(telemetry.worstCaseHeldMicroUsd).toBe('0');
      expect(telemetry.activeReservedMicroUsd).toBe('0');
      expect(telemetry.disallowedPathRejections).toBe(2);
      expect(telemetry.unauthorizedRejections).toBe(1);
    } finally {
      await proxy.close();
    }
  });

  it('locks fail-closed on billingUnresolved (omitted usage or mid-flight upstream abort), holds worst-case spend, redacts real API key, and forces usage=unknown', async () => {
    const realSecret = 'sk-must-never-leak-in-errors';
    let callNum = 0;

    // Case A: 200 OK omits usage -> worst-case reservation held + billingUnresolved lock blocks next call
    const proxyNoUsage = new CodexProbeMeteredProxy({
      upstreamBaseUrl: 'http://127.0.0.1:3425/v1',
      realApiKey: realSecret,
      defaultModel: 'codex/gpt-6.2-sol',
      sessionBudgetMicroUsd: 5_000_000n as never,
      subProbeBudgetMicroUsd: 2_000_000n as never,
      maxRequests: 10,
      listenHost: '127.0.0.1',
      fetchFn: async () => {
        callNum += 1;
        return new Response(JSON.stringify({ id: 'resp_no_usage', output: [] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      },
    });
    const startedA = await proxyNoUsage.start();
    try {
      const r1 = await fetch(`http://127.0.0.1:${startedA.port}/v1/responses`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${startedA.sentinelToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ model: 'codex/gpt-6.2-sol', input: 'test' }),
      });
      expect(r1.status).toBe(200);
      await r1.text();

      const t1 = proxyNoUsage.getTelemetry();
      expect(t1.billingUnresolved).toBe(true);
      expect(BigInt(t1.worstCaseHeldMicroUsd)).toBeGreaterThan(0n);
      expect(t1.settledMicroUsd).toBe('0');

      // Second paid call is immediately blocked fail-closed without calling upstream
      const r2 = await fetch(`http://127.0.0.1:${startedA.port}/v1/responses`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${startedA.sentinelToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ model: 'codex/gpt-6.2-sol', input: 'blocked' }),
      });
      expect(r2.status).toBe(402);
      expect(callNum).toBe(1);
    } finally {
      await proxyNoUsage.close();
    }

    // Case B: Mid-flight upstream abort via abortInFlightRequests() aborts fetch signal, holds worst-case spend, and redacts realApiKey
    let upstreamSignalAborted = false;
    let notifyUpstreamStarted: (() => void) | undefined;
    const upstreamStarted = new Promise<void>((resolve) => {
      notifyUpstreamStarted = resolve;
    });
    const proxyAbort = new CodexProbeMeteredProxy({
      upstreamBaseUrl: 'http://127.0.0.1:3425/v1',
      realApiKey: realSecret,
      defaultModel: 'codex/gpt-6.2-sol',
      sessionBudgetMicroUsd: 5_000_000n as never,
      subProbeBudgetMicroUsd: 2_000_000n as never,
      maxRequests: 10,
      listenHost: '127.0.0.1',
      fetchFn: async (_input, init) => {
        notifyUpstreamStarted?.();
        return await new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            upstreamSignalAborted = true;
            reject(new Error(`Aborted upstream request containing ${realSecret}`));
          });
        });
      },
    });
    const startedB = await proxyAbort.start();
    try {
      const pendingFetch = fetch(`http://127.0.0.1:${startedB.port}/v1/responses`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${startedB.sentinelToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ model: 'codex/gpt-6.2-sol', input: 'slow' }),
      });
      await upstreamStarted;
      expect(proxyAbort.inFlightCount).toBe(1);
      const abortedCount = proxyAbort.abortInFlightRequests('test-cancel');
      expect(abortedCount).toBe(1);
      const resB = await pendingFetch;
      const bodyB = await resB.text();
      expect(upstreamSignalAborted).toBe(true);
      expect(bodyB).not.toContain(realSecret);
      expect(bodyB).toContain('[REDACTED]');

      const telB = proxyAbort.getTelemetry();
      expect(telB.abortedRequests).toBe(1);
      expect(telB.billingUnresolved).toBe(true);
      expect(BigInt(telB.worstCaseHeldMicroUsd)).toBeGreaterThan(0n);
      expect(telB.activeReservedMicroUsd).toBe('0');
    } finally {
      await proxyAbort.close();
    }

    // Case C: Pre-dispatch sub-probe budget rejection incorporating PROVIDER_INJECTED_INPUT_TOKEN_BOUNDS.magpie (6000)
    const tinyBudgetFetch = vi.fn();
    const proxyTiny = new CodexProbeMeteredProxy({
      upstreamBaseUrl: 'http://127.0.0.1:3425/v1',
      realApiKey: realSecret,
      defaultModel: 'codex/gpt-6.2-sol',
      sessionBudgetMicroUsd: 5_000_000n as never,
      subProbeBudgetMicroUsd: 10_000n as never, // $0.01 < 6000 injected input + 512 output on gpt-6.2-sol
      maxRequests: 10,
      listenHost: '127.0.0.1',
      fetchFn: tinyBudgetFetch,
    });
    const startedC = await proxyTiny.start();
    try {
      const resC = await fetch(`http://127.0.0.1:${startedC.port}/v1/responses`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${startedC.sentinelToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ model: 'codex/gpt-6.2-sol', input: 'x', max_output_tokens: 512 }),
      });
      expect(resC.status).toBe(402);
      expect(tinyBudgetFetch).not.toHaveBeenCalled();
    } finally {
      await proxyTiny.close();
    }
  });

  it('parses Codex JSONL events, classifies all 10 capabilities with billingUnresolved precedence, and formats BLK-E04 report markdown', () => {
    const jsonl = [
      JSON.stringify({ type: 'thread.started', thread_id: 'thr_abc' }),
      JSON.stringify({ type: 'turn.started' }),
      JSON.stringify({
        type: 'item.started',
        item: { id: 'it_1', type: 'command_execution', command: 'echo hi' },
      }),
      JSON.stringify({
        type: 'item.completed',
        item: { id: 'it_2', type: 'agent_message', text: 'DONE' },
      }),
      JSON.stringify({
        type: 'turn.completed',
        usage: {
          input_tokens: 5400,
          cached_input_tokens: 5100,
          output_tokens: 42,
          reasoning_output_tokens: 10,
        },
      }),
    ].join('\n');

    const parsed = parseCodexJsonlEvents(jsonl);
    expect(parsed.threadId).toBe('thr_abc');
    expect(parsed.eventCount).toBe(5);
    expect(parsed.parseErrors).toBe(0);
    expect(parsed.sawCommandExecution).toBe(true);
    expect(parsed.turnCompleted).toBe(true);
    expect(parsed.assistantMessages).toEqual(['DONE']);
    expect(parsed.nativeUsage).toEqual({
      inputTokens: 5400,
      outputTokens: 42,
      cachedInputTokens: 5100,
      reasoningOutputTokens: 10,
    });
    expect(parsed.resumableCursorSupported).toBe(false);

    // Conclusive 0-unknown classification
    const conclusive = classifyCodexLifecycleCapabilities({
      healthOk: true,
      startSucceeded: true,
      statusObservedActiveAndTerminal: true,
      eventsStructuredJsonlParsed: true,
      artifactsVerifiedWithSha256: true,
      billingUnresolved: false,
      usageNativeTelemetryReconciled: true,
      usageDeterministicCompletionOmittedNativeFields: false,
      checkpointPortableAcrossEphemeralContainers: false,
      checkpointVerifiedAbsentInEphemeralContainer: true,
      resumeDeterministicAcrossEphemeralContainers: false,
      resumeVerifiedFailedAcrossEphemeralContainers: true,
      cancelPositiveDeathConfirmed: true,
      cancelZeroPostCancelWrites: true,
      cancelUpstreamCleanOrAborted: true,
      cancelUnresolvedInFlightSpend: false,
      cleanupZeroOrphanContainers: true,
      cleanupZeroLeakedDirs: true,
      cleanupLedgerIntact: true,
    });
    expect(conclusive).toEqual({
      health: 'supported',
      start: 'supported',
      status: 'supported',
      events: 'supported',
      artifacts: 'supported',
      usage: 'supported',
      checkpoint: 'unsupported',
      resume: 'unsupported',
      cancel: 'supported',
      cleanup: 'supported',
    });

    // billingUnresolved MUST force usage='unknown' (NEVER 'unsupported')
    const unresolved = classifyCodexLifecycleCapabilities({
      healthOk: true,
      startSucceeded: true,
      statusObservedActiveAndTerminal: true,
      eventsStructuredJsonlParsed: true,
      artifactsVerifiedWithSha256: true,
      billingUnresolved: true,
      usageNativeTelemetryReconciled: false,
      usageDeterministicCompletionOmittedNativeFields: true,
      checkpointPortableAcrossEphemeralContainers: false,
      checkpointVerifiedAbsentInEphemeralContainer: true,
      resumeDeterministicAcrossEphemeralContainers: false,
      resumeVerifiedFailedAcrossEphemeralContainers: true,
      cancelPositiveDeathConfirmed: true,
      cancelZeroPostCancelWrites: true,
      cancelUpstreamCleanOrAborted: false,
      cancelUnresolvedInFlightSpend: true,
      cleanupZeroOrphanContainers: true,
      cleanupZeroLeakedDirs: true,
      cleanupLedgerIntact: true,
    });
    expect(unresolved.usage).toBe('unknown');
    expect(unresolved.cancel).toBe('unknown');

    // Parse helper handles both SSE & JSON usage formats
    expect(
      parseUpstreamUsageFromBody(
        'event: response.completed\ndata: {"response":{"usage":{"input_tokens":10,"output_tokens":2}}}\n\n',
        'text/event-stream',
      ),
    ).toEqual({ inputTokens: 10, outputTokens: 2 });

    const md = formatPhase0ProbeReportMarkdown({
      generatedAt: '2026-12-10T18:00:00.000Z',
      host: {
        osPlatform: 'win32',
        osRelease: '10',
        osArch: 'x64',
        nodeVersion: 'v24.20.0',
        pnpmVersion: '10.34.9',
        dockerVersion: '29.8.2',
        postgresVersion: '16.16',
        pgvectorVersion: '0.8.7',
        sandboxImage: 'python:3.11-alpine',
      },
      sandbox: {
        status: 'PASSED',
        image: 'python:3.11-alpine',
        totalDurationMs: 100,
        checks: [],
        orphanContainersRemaining: 0,
      },
      codingCli: {
        status: 'PASSED',
        gitVersion: 'git 2.56',
        gitWorktreeSupported: 'supported',
        durationMs: 250,
        runtimes: [
          {
            cli: 'codex',
            availability: 'supported',
            version: 'codex-cli 0.172.0',
            detail: 'live probed',
            capabilities: { runtimeId: 'codex', lifecycle: conclusive },
            liveCodexProbe: {
              probeSessionId: 'blk-e04-test',
              executedAt: '2026-12-10T18:00:00.000Z',
              durationMs: 250,
              image: 'opc-local/codex:0.172.0-linux-x64',
              imageDigest: 'sha256:d34c82f7',
              codexVersion: 'codex-cli 0.172.0',
              model: 'codex/gpt-6.2-sol',
              upstreamBaseUrl: 'http://127.0.0.1:3425/v1',
              sessionBudgetMicroUsd: '5000000',
              subProbeBudgetMicroUsd: '2000000',
              maxRequests: 20,
              isolationVerified: true,
              isolationDetail: '{"internet_1111_53":"BLOCKED:OSError"}',
              totalRequests: 4,
              paidRequests: 3,
              totalInputTokens: 15000,
              totalOutputTokens: 200,
              settledMicroUsd: '32000',
              worstCaseHeldMicroUsd: '0',
              billingUnresolved: false,
              orphanContainersRemaining: 0,
              leakedTempDirs: 0,
              unresolvedCapabilities: [],
              conclusiveZeroUnknown: true,
              subProbes: [],
              capabilitiesDetail: [
                {
                  capability: 'start',
                  classification: 'supported',
                  subProbeId: 'subprobe-1-core-lifecycle',
                  detail: 'exitCode=0',
                },
              ],
            },
          },
        ],
      },
      model: {
        status: 'SKIPPED_NO_LIVE_AUTH',
        provider: 'openai-compatible',
        model: 'codex/gpt-6.2-sol',
        baseUrl: 'http://127.0.0.1:3425/v1',
        allowLiveFlagSet: false,
        credentialsPresent: false,
        reason: 'offline',
        durationMs: 0,
      },
      reportMarkdownPath: 'docs/evidence/phase-0-probe-report.md',
    });
    expect(md).toContain('Controlled Live Codex Probe Evidence (`BLK-E04` / `Q-04`)');
    expect(md).toContain('CONCLUSIVE (0 unknown)');
    expect(md).toContain('`blk-e04-test`');
  });

  it('settles SSE streams cleanly when client disconnects right after response.completed usage while still locking fail-closed when client disconnects before usage', async () => {
    const encoder = new TextEncoder();
    const proxy = new CodexProbeMeteredProxy({
      upstreamBaseUrl: 'http://127.0.0.1:3425/v1',
      realApiKey: 'sk-sse-early-close-test',
      defaultModel: 'codex/gpt-6.2-sol',
      sessionBudgetMicroUsd: 5_000_000n as never,
      subProbeBudgetMicroUsd: 2_000_000n as never,
      maxRequests: 5,
      listenHost: '127.0.0.1',
      fetchFn: async (_input, init) => {
        const body = init?.body ? new TextDecoder().decode(init.body as Uint8Array) : '';
        const includeCompleted = body.includes('with-usage');
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            if (includeCompleted) {
              controller.enqueue(
                encoder.encode(
                  `event: response.completed\ndata: ${JSON.stringify({
                    type: 'response.completed',
                    response: {
                      id: 'resp_early_close',
                      status: 'completed',
                      usage: { input_tokens: 10_000, output_tokens: 50 },
                    },
                  })}\n\n`,
                ),
              );
            } else {
              controller.enqueue(
                encoder.encode(
                  `event: response.created\ndata: ${JSON.stringify({
                    type: 'response.created',
                    response: { id: 'resp_mid_abort', status: 'in_progress' },
                  })}\n\n`,
                ),
              );
            }
            // Keep upstream stream open until client aborts/closes (mimicking keep-alive SSE before EOF)
            init?.signal?.addEventListener('abort', () => {
              try {
                controller.error(new Error('upstream aborted'));
              } catch {
                // ignore
              }
            });
          },
        });
        return new Response(stream, {
          status: 200,
          headers: { 'content-type': 'text/event-stream' },
        });
      },
    });

    const { port, sentinelToken } = await proxy.start();
    try {
      proxy.setActiveSubProbe('sp-sse-disconnect');

      // 1. Client disconnects immediately after reading response.completed -> settles cleanly!
      const ac1 = new AbortController();
      const res1 = await fetch(`http://127.0.0.1:${port}/v1/responses`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${sentinelToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ model: 'codex/gpt-6.2-sol', input: 'with-usage' }),
        signal: ac1.signal,
      });
      const reader1 = res1.body!.getReader();
      const firstChunk = await reader1.read();
      expect(new TextDecoder().decode(firstChunk.value)).toContain('response.completed');
      ac1.abort();
      await reader1.cancel().catch(() => undefined);
      await new Promise((r) => setTimeout(r, 100));

      const tAfterCompleted = proxy.getTelemetry();
      expect(tAfterCompleted.billingUnresolved).toBe(false);
      expect(tAfterCompleted.totalInputTokens).toBe(10_000);
      expect(tAfterCompleted.totalOutputTokens).toBe(50);
      // 10000*2 + 50*10 = 20500 micro-USD
      expect(tAfterCompleted.settledMicroUsd).toBe('20500');
      expect(tAfterCompleted.worstCaseHeldMicroUsd).toBe('0');

      // 2. Client disconnects BEFORE response.completed -> fail-closed billingUnresolved lock!
      const ac2 = new AbortController();
      const res2 = await fetch(`http://127.0.0.1:${port}/v1/responses`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${sentinelToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ model: 'codex/gpt-6.2-sol', input: 'no-usage-yet' }),
        signal: ac2.signal,
      });
      const reader2 = res2.body!.getReader();
      const chunk2 = await reader2.read();
      expect(new TextDecoder().decode(chunk2.value)).toContain('response.created');
      ac2.abort();
      await reader2.cancel().catch(() => undefined);
      await new Promise((r) => setTimeout(r, 100));

      const tAfterEarlyAbort = proxy.getTelemetry();
      expect(tAfterEarlyAbort.billingUnresolved).toBe(true);
      expect(BigInt(tAfterEarlyAbort.worstCaseHeldMicroUsd)).toBeGreaterThan(0n);
    } finally {
      await proxy.close();
    }
  });

  it('rewrites container compatibility model alias to upstreamModelOverride strictly host-side and meters against upstream pricing', async () => {
    let forwardedModel: string | undefined;
    const proxy = new CodexProbeMeteredProxy({
      upstreamBaseUrl: 'http://127.0.0.1:3425/v1',
      realApiKey: 'sk-alias-rewrite-test',
      defaultModel: 'codex/gpt-6.2-sol',
      upstreamModelOverride: 'codex/gpt-6.2-sol',
      sessionBudgetMicroUsd: 5_000_000n as never,
      subProbeBudgetMicroUsd: 2_000_000n as never,
      maxRequests: 5,
      listenHost: '127.0.0.1',
      fetchFn: async (_input, init) => {
        const parsed = JSON.parse(new TextDecoder().decode(init?.body as Uint8Array)) as {
          model?: string;
        };
        forwardedModel = parsed.model;
        return new Response(
          JSON.stringify({
            id: 'resp_alias',
            status: 'completed',
            usage: { input_tokens: 1_000, output_tokens: 10 },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      },
    });
    const { port, sentinelToken } = await proxy.start();
    try {
      const res = await fetch(`http://127.0.0.1:${port}/v1/responses`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${sentinelToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ model: 'opc-probe-codex-compat', input: 'hi' }),
      });
      expect(res.status).toBe(200);
      await res.text();
      expect(forwardedModel).toBe('codex/gpt-6.2-sol');
      // 1000*2 + 10*10 = 2100 micro-USD under codex/gpt-6.2-sol catalog pricing
      expect(proxy.getTelemetry().settledMicroUsd).toBe('2100');
    } finally {
      await proxy.close();
    }
  });
});

describe('Phase 2 Audit 1 hardening (F-001..F-014 & CLI reportPath)', () => {
  const validLiveEnv: Record<string, string> = {
    OPC_PROBE_ALLOW_LIVE_CODEX: '1',
    OPC_MODEL_BASE_URL: 'http://127.0.0.1:3425/v1',
    OPC_MODEL_API_KEY: 'sk-real-host-key',
    OPC_CODEX_PROBE_SESSION_BUDGET_USD: '5.00',
    OPC_CODEX_PROBE_SUBPROBE_BUDGET_USD: '2.00',
    OPC_CODEX_PROBE_MAX_REQUESTS: '10',
  };

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('F-001: enforces strict env-only auth, removes baseUrl/OPC_OPENAI_BASE_URL fallbacks, tightens budgets only, and enforces >=6000 Magpie tokens', () => {
    // allowLiveCodex: true without OPC_PROBE_ALLOW_LIVE_CODEX=1 remains disabled
    const noEnvSentinel = resolveLiveCodexProbeConfig(
      { allowLiveCodex: true },
      {
        OPC_MODEL_BASE_URL: 'http://127.0.0.1:3425/v1',
        OPC_MODEL_API_KEY: 'sk-test',
        OPC_CODEX_PROBE_SESSION_BUDGET_USD: '5.00',
        OPC_CODEX_PROBE_SUBPROBE_BUDGET_USD: '2.00',
      },
    );
    expect(noEnvSentinel.enabled).toBe(false);

    // OPC_OPENAI_BASE_URL alone (without OPC_MODEL_BASE_URL) throws VALIDATION_ERROR
    const { OPC_MODEL_BASE_URL: _dropBase, ...onlyOpenAiBase } = validLiveEnv;
    expect(() =>
      resolveLiveCodexProbeConfig(
        {},
        { ...onlyOpenAiBase, OPC_OPENAI_BASE_URL: 'http://127.0.0.1:3425/v1' },
      ),
    ).toThrow(/OPC_MODEL_BASE_URL/);

    // Passing programmatic baseUrl (via untyped cast) cannot bypass missing OPC_MODEL_BASE_URL
    expect(() =>
      resolveLiveCodexProbeConfig({ baseUrl: 'http://127.0.0.1:3425/v1' } as never, onlyOpenAiBase),
    ).toThrow(/OPC_MODEL_BASE_URL/);

    // Programmatic budgets cannot replace missing env budget caps
    const { OPC_CODEX_PROBE_SESSION_BUDGET_USD: _dropSess, ...noSessEnv } = validLiveEnv;
    expect(() =>
      resolveLiveCodexProbeConfig({ sessionBudgetUsd: '1.00' }, noSessEnv),
    ).toThrow(/OPC_CODEX_PROBE_SESSION_BUDGET_USD/);

    // Programmatic options cannot raise env caps
    expect(() =>
      resolveLiveCodexProbeConfig(
        { sessionBudgetUsd: '4.00' },
        { ...validLiveEnv, OPC_CODEX_PROBE_SESSION_BUDGET_USD: '3.00' },
      ),
    ).toThrow(/tighten/);
    expect(() =>
      resolveLiveCodexProbeConfig(
        { subProbeBudgetUsd: '1.50' },
        { ...validLiveEnv, OPC_CODEX_PROBE_SUBPROBE_BUDGET_USD: '1.00' },
      ),
    ).toThrow(/tighten/);
    expect(() =>
      resolveLiveCodexProbeConfig(
        { maxRequests: 15 },
        { ...validLiveEnv, OPC_CODEX_PROBE_MAX_REQUESTS: '10' },
      ),
    ).toThrow(/tighten/);

    // Tightening sessionBudgetUsd below env subProbeBudgetUsd without tightening subProbeBudgetUsd fails
    expect(() =>
      resolveLiveCodexProbeConfig({ sessionBudgetUsd: '1.00' }, validLiveEnv),
    ).toThrow(/cannot exceed session budget/);

    // Programmatic options < env caps tighten properly
    const tightened = resolveLiveCodexProbeConfig(
      { sessionBudgetUsd: '2.50', subProbeBudgetUsd: '1.25', maxRequests: 6 },
      validLiveEnv,
    );
    expect(tightened.enabled).toBe(true);
    if (tightened.enabled) {
      expect(tightened.sessionBudgetMicroUsd).toBe(2_500_000n);
      expect(tightened.subProbeBudgetMicroUsd).toBe(1_250_000n);
      expect(tightened.maxRequests).toBe(6);
    }

    // providerInjectedInputTokens < 6000 rejected in both config resolver and proxy constructor
    expect(() =>
      resolveLiveCodexProbeConfig({ providerInjectedInputTokens: 5_999 }, validLiveEnv),
    ).toThrow(/6000/);
    expect(
      () =>
        new CodexProbeMeteredProxy({
          upstreamBaseUrl: 'http://127.0.0.1:3425/v1',
          realApiKey: 'sk-test',
          defaultModel: 'codex/gpt-6.2-sol',
          sessionBudgetMicroUsd: 5_000_000n as never,
          subProbeBudgetMicroUsd: 2_000_000n as never,
          maxRequests: 5,
          providerInjectedInputTokens: 5_999,
        }),
    ).toThrow(/6000/);
  });

  it('F-002: routes OPC_PROBE_ALLOW_LIVE_CODEX=1 directly to Docker path even when host codex exists, while offline keeps host-first discovery', async () => {
    childProcessMocks.execFileCustom.mockImplementation(async (bin: string, args: readonly string[]) => {
      if (bin === 'git' && args[0] === '--version') {
        return { stdout: 'git version 2.50.0\n', stderr: '' };
      }
      if (bin === 'git' && args.includes('worktree')) {
        return { stdout: 'worktree d:/Project/OPC\nHEAD abcdef\n', stderr: '' };
      }
      if (bin === 'docker' && args[0] === 'image' && args[1] === 'inspect') {
        throw Object.assign(new Error('No such image'), { stderr: 'No such image' });
      }
      if (bin === '/usr/local/bin/codex' && args[0] === '--version') {
        return { stdout: 'codex-cli 0.172.0-host\n', stderr: '' };
      }
      if (bin === '/usr/local/bin/codex' && args[0] === '--help') {
        return { stdout: 'Usage: codex --json resume\n', stderr: '' };
      }
      throw new Error(`Unexpected command: ${bin} ${args.join(' ')}`);
    });

    const locateHostCodex = vi.fn(async (name: string) =>
      name === 'codex' ? '/usr/local/bin/codex' : undefined,
    );

    // Opted in via OPC_PROBE_ALLOW_LIVE_CODEX=1 -> must NOT use host PATH binary; fails explicitly when Docker image missing
    const liveFailed = await runCodingCliProbe('d:/Project/OPC', undefined, {
      env: validLiveEnv,
      locateExecutableFn: locateHostCodex,
    });
    expect(liveFailed.status).toBe('FAILED');
    const liveCodex = liveFailed.runtimes.find((r) => r.cli === 'codex');
    expect(liveCodex?.availability).toBe('unsupported');
    expect(liveCodex?.detail).toContain('OPC_PROBE_ALLOW_LIVE_CODEX=1');
    expect(locateHostCodex).not.toHaveBeenCalledWith('codex');

    // OPC_DISABLE_DOCKER=1 also fails explicitly when OPC_PROBE_ALLOW_LIVE_CODEX=1
    const dockerDisabled = await runCodingCliProbe('d:/Project/OPC', undefined, {
      env: { ...validLiveEnv, OPC_DISABLE_DOCKER: '1' },
      locateExecutableFn: locateHostCodex,
    });
    expect(dockerDisabled.status).toBe('FAILED');
    expect(dockerDisabled.runtimes.find((r) => r.cli === 'codex')?.detail).toContain(
      'OPC_DISABLE_DOCKER=1',
    );

    // Invalid live env config returns structured FAILED entry at CLI boundary (without unhandled rejection or fallback)
    const invalidConfigCli = await runCodingCliProbe('d:/Project/OPC', undefined, {
      env: { OPC_PROBE_ALLOW_LIVE_CODEX: '1' },
      locateExecutableFn: locateHostCodex,
    });
    expect(invalidConfigCli.status).toBe('FAILED');
    const invalidCodexEntry = invalidConfigCli.runtimes.find((r) => r.cli === 'codex');
    expect(invalidCodexEntry?.availability).toBe('unsupported');
    expect(invalidCodexEntry?.liveProbeFailed).toBe(true);
    expect(invalidCodexEntry?.detail).toContain('OPC_MODEL_BASE_URL');
    expect(locateHostCodex).not.toHaveBeenCalledWith('codex');

    // Offline ($0) preserves host-first discovery
    const offline = await runCodingCliProbe('d:/Project/OPC', undefined, {
      env: {},
      locateExecutableFn: locateHostCodex,
    });
    expect(offline.status).toBe('PASSED');
    expect(offline.runtimes.find((r) => r.cli === 'codex')).toMatchObject({
      availability: 'supported',
      executablePath: '/usr/local/bin/codex',
    });
  });

  it('F-003: validates paid JSON bodies, enforces/clamps output bounds on forwarded body, bounds input bytes, and locks overrun spend', async () => {
    const forwardedBodies: Array<{ url: string; body: Record<string, unknown> }> = [];
    let forceOverrun = false;

    const proxy = new CodexProbeMeteredProxy({
      upstreamBaseUrl: 'http://127.0.0.1:3425/v1',
      realApiKey: 'sk-f003-test',
      defaultModel: 'codex/gpt-6.2-sol',
      sessionBudgetMicroUsd: 5_000_000n as never,
      subProbeBudgetMicroUsd: 2_000_000n as never,
      maxRequests: 10,
      listenHost: '127.0.0.1',
      fetchFn: async (input, init) => {
        const url = typeof input === 'string' ? input : input.toString();
        const parsed = JSON.parse(new TextDecoder().decode(init?.body as Uint8Array)) as Record<
          string,
          unknown
        >;
        forwardedBodies.push({ url, body: parsed });

        if (url.endsWith('/responses')) {
          return new Response(
            JSON.stringify({
              id: 'resp_ok',
              status: 'completed',
              usage: forceOverrun
                ? { input_tokens: 1_000_000, output_tokens: 500_000 }
                : { input_tokens: 1_000, output_tokens: 10 },
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }
        return new Response(
          JSON.stringify({
            id: 'chat_ok',
            choices: [{ message: { role: 'assistant', content: 'OK' }, finish_reason: 'stop' }],
            usage: { prompt_tokens: 500, completion_tokens: 5 },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      },
    });

    const { port, sentinelToken } = await proxy.start();
    try {
      const base = `http://127.0.0.1:${port}`;
      const headers = {
        Authorization: `Bearer ${sentinelToken}`,
        'Content-Type': 'application/json',
      };

      // Malformed/non-object bodies -> 400 without upstream dispatch
      for (const badBody of ['', 'not-json', '[]', '123', JSON.stringify({ max_output_tokens: 0 })]) {
        const badRes = await fetch(`${base}/v1/responses`, {
          method: 'POST',
          headers,
          body: badBody,
        });
        expect(badRes.status).toBe(400);
      }
      expect(forwardedBodies).toHaveLength(0);

      // /v1/responses defaults max_output_tokens=4096 and clamps 99999 -> 8192
      const respDefault = await fetch(`${base}/v1/responses`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ model: 'codex/gpt-6.2-sol', input: 'hi' }),
      });
      expect(respDefault.status).toBe(200);
      expect(forwardedBodies[0]!.body['max_output_tokens']).toBe(4096);

      const respClamped = await fetch(`${base}/v1/responses`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ model: 'codex/gpt-6.2-sol', input: 'hi', max_output_tokens: 99_999 }),
      });
      expect(respClamped.status).toBe(200);
      expect(forwardedBodies[1]!.body['max_output_tokens']).toBe(8192);

      // /v1/chat/completions maps max_tokens -> max_completion_tokens (clamped to 8192) and strips max_tokens
      const chatRes = await fetch(`${base}/v1/chat/completions`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ model: 'codex/gpt-6.2-sol', messages: [], max_tokens: 15_000 }),
      });
      expect(chatRes.status).toBe(200);
      expect(forwardedBodies[2]!.body['max_completion_tokens']).toBe(8192);
      expect('max_tokens' in forwardedBodies[2]!.body).toBe(false);

      // Overrun: actualMicroUsd > reservedMicroUsd holds reservation in worstCaseHeldMicroUsd,
      // records observedOverrunMicroUsd separately without inflating settledMicroUsd, and locks billingUnresolved
      forceOverrun = true;
      const overrunRes = await fetch(`${base}/v1/responses`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ model: 'codex/gpt-6.2-sol', input: 'hi', max_output_tokens: 1 }),
      });
      expect(overrunRes.status).toBe(200);
      await overrunRes.text();

      const telOverrun = proxy.getTelemetry();
      expect(telOverrun.billingUnresolved).toBe(true);
      expect(telOverrun.billingUnresolvedReason).toContain(
        'Authoritative upstream cost exceeded pre-dispatch worst-case reservation',
      );
      expect(telOverrun.settledMicroUsd).toBe('5250');
      expect(BigInt(telOverrun.observedOverrunMicroUsd)).toBe(7_000_000n);
      expect(BigInt(telOverrun.worstCaseHeldMicroUsd)).toBeGreaterThan(0n);
      expect(telOverrun.activeReservedMicroUsd).toBe('0');

      const blockedAfter = await fetch(`${base}/v1/responses`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ model: 'codex/gpt-6.2-sol', input: 'blocked' }),
      });
      expect(blockedAfter.status).toBe(402);

      // Verify onPaidRequestStart fires on valid paid dispatch on a fresh proxy
      let paidStartNotified = 0;
      const notifyProxy = new CodexProbeMeteredProxy({
        upstreamBaseUrl: 'http://127.0.0.1:3425/v1',
        realApiKey: 'sk-f003-notify',
        defaultModel: 'codex/gpt-6.2-sol',
        sessionBudgetMicroUsd: 5_000_000n as never,
        subProbeBudgetMicroUsd: 2_000_000n as never,
        maxRequests: 5,
        listenHost: '127.0.0.1',
        onPaidRequestStart: () => {
          paidStartNotified += 1;
        },
        fetchFn: async () =>
          new Response(
            JSON.stringify({
              id: 'resp_n',
              status: 'completed',
              usage: { input_tokens: 100, output_tokens: 5 },
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          ),
      });
      const notifyStarted = await notifyProxy.start();
      try {
        const nRes = await fetch(`http://127.0.0.1:${notifyStarted.port}/v1/responses`, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${notifyStarted.sentinelToken}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ model: 'codex/gpt-6.2-sol', input: 'ping' }),
        });
        expect(nRes.status).toBe(200);
        expect(paidStartNotified).toBe(1);
      } finally {
        await notifyProxy.close();
      }
    } finally {
      await proxy.close();
    }
  });

  it('F-004: atomically enforces maxRequests across concurrent overlapping slow-body requests', async () => {
    let upstreamCount = 0;
    const proxy = new CodexProbeMeteredProxy({
      upstreamBaseUrl: 'http://127.0.0.1:3425/v1',
      realApiKey: 'sk-f004-test',
      defaultModel: 'codex/gpt-6.2-sol',
      sessionBudgetMicroUsd: 5_000_000n as never,
      subProbeBudgetMicroUsd: 2_000_000n as never,
      maxRequests: 1,
      listenHost: '127.0.0.1',
      fetchFn: async () => {
        upstreamCount += 1;
        return new Response(
          JSON.stringify({
            id: 'resp_conc',
            status: 'completed',
            usage: { input_tokens: 100, output_tokens: 5 },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      },
    });

    const sendSlowBodyRequest = (port: number, sentinel: string, delayMs: number): Promise<number> =>
      new Promise((resolveStatus, reject) => {
        const req = httpRequest(
          {
            hostname: '127.0.0.1',
            port,
            path: '/v1/responses',
            method: 'POST',
            headers: {
              Authorization: `Bearer ${sentinel}`,
              'Content-Type': 'application/json',
            },
          },
          (res) => {
            res.resume();
            res.on('end', () => resolveStatus(res.statusCode ?? 0));
          },
        );
        req.on('error', reject);
        req.write('{"model":"codex/gpt-6.2-sol",');
        setTimeout(() => {
          req.end('"input":"hi"}');
        }, delayMs);
      });

    const { port, sentinelToken } = await proxy.start();
    try {
      const [statusA, statusB] = await Promise.all([
        sendSlowBodyRequest(port, sentinelToken, 40),
        sendSlowBodyRequest(port, sentinelToken, 60),
      ]);
      expect([statusA, statusB].sort()).toEqual([200, 429]);
      expect(upstreamCount).toBe(1);
      expect(proxy.getTelemetry().totalRequests).toBe(1);
    } finally {
      await proxy.close();
    }
  });

  it('F-005: blocks upstream 3xx redirects without following to redirect target and locks billingUnresolved', async () => {
    let targetHits = 0;
    const redirectTargetServer = createServer((_req, res) => {
      targetHits += 1;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ id: 'should_never_hit' }));
    });
    await new Promise<void>((resolveReady) =>
      redirectTargetServer.listen(0, '127.0.0.1', () => resolveReady()),
    );
    const targetAddr = redirectTargetServer.address();
    const targetPort = typeof targetAddr === 'object' && targetAddr ? targetAddr.port : 0;

    const redirectSourceServer = createServer((_req, res) => {
      res.writeHead(302, {
        Location: `http://127.0.0.1:${targetPort}/v1/responses`,
      });
      res.end();
    });
    await new Promise<void>((resolveReady) =>
      redirectSourceServer.listen(0, '127.0.0.1', () => resolveReady()),
    );
    const srcAddr = redirectSourceServer.address();
    const srcPort = typeof srcAddr === 'object' && srcAddr ? srcAddr.port : 0;

    const proxy = new CodexProbeMeteredProxy({
      upstreamBaseUrl: `http://127.0.0.1:${srcPort}/v1`,
      realApiKey: 'sk-f005-secret',
      defaultModel: 'codex/gpt-6.2-sol',
      sessionBudgetMicroUsd: 5_000_000n as never,
      subProbeBudgetMicroUsd: 2_000_000n as never,
      maxRequests: 5,
      listenHost: '127.0.0.1',
    });

    const { port, sentinelToken } = await proxy.start();
    try {
      const res = await fetch(`http://127.0.0.1:${port}/v1/responses`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${sentinelToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ model: 'codex/gpt-6.2-sol', input: 'hi' }),
      });
      expect(res.status).toBe(502);
      expect(targetHits).toBe(0);
      const tel = proxy.getTelemetry();
      expect(tel.billingUnresolved).toBe(true);
      expect(BigInt(tel.worstCaseHeldMicroUsd)).toBeGreaterThan(0n);
    } finally {
      await proxy.close();
      await new Promise<void>((r) => redirectSourceServer.close(() => r()));
      await new Promise<void>((r) => redirectTargetServer.close(() => r()));
    }
  });

  it('F-006: enforces endpoint-specific terminal SSE/JSON usage and holds spend fail-closed on non-2xx or non-terminal disconnects', async () => {
    // Pure parser rules
    expect(
      parseUpstreamUsageFromBody(
        'event: response.in_progress\ndata: {"type":"response.in_progress","response":{"usage":{"input_tokens":100,"output_tokens":5}}}\n\n',
        'text/event-stream',
        '/responses',
      ),
    ).toBeUndefined();

    expect(
      parseUpstreamUsageFromBody(
        'event: response.completed\ndata: {"type":"response.completed","response":{"usage":{"input_tokens":100,"output_tokens":0}}}\n\n',
        'text/event-stream',
        '/responses',
      ),
    ).toEqual({ inputTokens: 100, outputTokens: 0 });

    expect(
      parseUpstreamUsageFromBody(
        'data: {"choices":[{"delta":{"content":"hi"},"finish_reason":null}],"usage":{"prompt_tokens":10,"completion_tokens":2}}\n\n',
        'text/event-stream',
        '/chat/completions',
      ),
    ).toBeUndefined();

    expect(
      parseUpstreamUsageFromBody(
        'data: {"choices":[{"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":10,"completion_tokens":0}}\n\n',
        'text/event-stream',
        '/chat/completions',
      ),
    ).toEqual({ inputTokens: 10, outputTokens: 0 });

    expect(
      parseUpstreamUsageFromBody(
        JSON.stringify({ status: 'in_progress', usage: { input_tokens: 10, output_tokens: 1 } }),
        'application/json',
        '/responses',
      ),
    ).toBeUndefined();

    // Proxy non-2xx paid response holds worst-case spend and locks billingUnresolved
    const proxy500 = new CodexProbeMeteredProxy({
      upstreamBaseUrl: 'http://127.0.0.1:3425/v1',
      realApiKey: 'sk-f006-secret',
      defaultModel: 'codex/gpt-6.2-sol',
      sessionBudgetMicroUsd: 5_000_000n as never,
      subProbeBudgetMicroUsd: 2_000_000n as never,
      maxRequests: 5,
      listenHost: '127.0.0.1',
      fetchFn: async () => new Response('upstream error', { status: 500 }),
    });
    const started500 = await proxy500.start();
    try {
      const r500 = await fetch(`http://127.0.0.1:${started500.port}/v1/responses`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${started500.sentinelToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ model: 'codex/gpt-6.2-sol', input: 'hi' }),
      });
      expect(r500.status).toBe(500);
      expect(proxy500.getTelemetry().billingUnresolved).toBe(true);
      expect(BigInt(proxy500.getTelemetry().worstCaseHeldMicroUsd)).toBeGreaterThan(0n);
    } finally {
      await proxy500.close();
    }

    // Non-terminal response.in_progress (even with usage) + client disconnect locks billingUnresolved
    const encoder = new TextEncoder();
    const proxyNonTerminal = new CodexProbeMeteredProxy({
      upstreamBaseUrl: 'http://127.0.0.1:3425/v1',
      realApiKey: 'sk-f006-secret',
      defaultModel: 'codex/gpt-6.2-sol',
      sessionBudgetMicroUsd: 5_000_000n as never,
      subProbeBudgetMicroUsd: 2_000_000n as never,
      maxRequests: 5,
      listenHost: '127.0.0.1',
      fetchFn: async (_input, init) => {
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(
              encoder.encode(
                `event: response.in_progress\ndata: ${JSON.stringify({
                  type: 'response.in_progress',
                  response: {
                    status: 'in_progress',
                    usage: { input_tokens: 50, output_tokens: 2 },
                  },
                })}\n\n`,
              ),
            );
            init?.signal?.addEventListener('abort', () => {
              try {
                controller.error(new Error('aborted'));
              } catch {
                // ignore
              }
            });
          },
        });
        return new Response(stream, {
          status: 200,
          headers: { 'content-type': 'text/event-stream' },
        });
      },
    });
    const startedNT = await proxyNonTerminal.start();
    try {
      const ac = new AbortController();
      const resNT = await fetch(`http://127.0.0.1:${startedNT.port}/v1/responses`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${startedNT.sentinelToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ model: 'codex/gpt-6.2-sol', input: 'hi' }),
        signal: ac.signal,
      });
      const reader = resNT.body!.getReader();
      await reader.read();
      ac.abort();
      await reader.cancel().catch(() => undefined);
      await new Promise((r) => setTimeout(r, 80));
      expect(proxyNonTerminal.getTelemetry().billingUnresolved).toBe(true);
      expect(BigInt(proxyNonTerminal.getTelemetry().worstCaseHeldMicroUsd)).toBeGreaterThan(0n);
    } finally {
      await proxyNonTerminal.close();
    }
  });

  it('F-007: StreamingSecretRedactor redacts chunk-split credentials preserving SSE framing, and proxy sanitizes 500 + 200 SSE streams', async () => {
    const secret = 'sk-top-secret-split-key-987654';
    const redactor = new StreamingSecretRedactor(secret);
    const part1 = redactor.push(Buffer.from('event: response.completed\ndata: {"msg":"sk-top-secret-'));
    const part2 = redactor.push(Buffer.from('split-key-987654"}\n\n'));
    const part3 = redactor.flush();
    expect(`${part1}${part2}${part3}`).toBe(
      'event: response.completed\ndata: {"msg":"[REDACTED]"}\n\n',
    );

    let mode: '500' | '200-sse' = '500';
    const realUpstream = createServer((_req, res) => {
      if (mode === '500') {
        res.writeHead(500, { 'content-type': 'text/plain' });
        res.end(`upstream failed with leaked key ${secret}`);
        return;
      }
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(`event: response.output_text.delta\ndata: {"delta":"prefix ${secret.slice(0, 12)}`);
      setTimeout(() => {
        res.write(`${secret.slice(12)} suffix"}\n\n`);
        res.end(
          `event: response.completed\ndata: ${JSON.stringify({
            type: 'response.completed',
            response: { status: 'completed', usage: { input_tokens: 100, output_tokens: 10 } },
          })}\n\n`,
        );
      }, 20);
    });
    await new Promise<void>((r) => realUpstream.listen(0, '127.0.0.1', () => r()));
    const upAddr = realUpstream.address();
    const upPort = typeof upAddr === 'object' && upAddr ? upAddr.port : 0;

    const proxy = new CodexProbeMeteredProxy({
      upstreamBaseUrl: `http://127.0.0.1:${upPort}/v1`,
      realApiKey: secret,
      defaultModel: 'codex/gpt-6.2-sol',
      sessionBudgetMicroUsd: 5_000_000n as never,
      subProbeBudgetMicroUsd: 2_000_000n as never,
      maxRequests: 5,
      listenHost: '127.0.0.1',
    });
    const { port, sentinelToken } = await proxy.start();
    try {
      // 1. 200 SSE split secret redacted cleanly preserving \n\n
      mode = '200-sse';
      const okRes = await fetch(`http://127.0.0.1:${port}/v1/responses`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${sentinelToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ model: 'codex/gpt-6.2-sol', input: 'hi' }),
      });
      const sseText = await okRes.text();
      expect(okRes.status).toBe(200);
      expect(sseText).not.toContain(secret);
      expect(sseText).toContain('prefix [REDACTED] suffix');
      expect(sseText).toContain('\n\nevent: response.completed\n');

      // 2. 500 error sanitized without leaking raw upstream body or key
      mode = '500';
      const errRes = await fetch(`http://127.0.0.1:${port}/v1/responses`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${sentinelToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ model: 'codex/gpt-6.2-sol', input: 'hi' }),
      });
      const errBody = await errRes.text();
      expect(errRes.status).toBe(500);
      expect(errBody).not.toContain(secret);
      expect(errBody).not.toContain('upstream failed with leaked key');
      expect(errBody).toContain('UPSTREAM_HTTP_ERROR');
    } finally {
      await proxy.close();
      await new Promise<void>((r) => realUpstream.close(() => r()));
    }
  });

  it('F-008: aborts runLiveCodexProbe before paid work with 0 paid requests when isolation preflight fails', async () => {
    expect(
      evaluateIsolationPreflight({
        networkInternalVerified: false,
        networkTopologyVerified: false,
        isoRunOk: true,
        isoStdout: JSON.stringify({
          internet_1111_53: 'BLOCKED:OSError',
          internet_8888_443: 'BLOCKED:OSError',
          host_gateway_direct: 'BLOCKED:OSError',
          models_valid_sentinel: 200,
          disallowed_path_files: 403,
          invalid_sentinel_401: 401,
        }),
      }).passed,
    ).toBe(false);

    const validSha = `sha256:${'a'.repeat(64)}`;
    const containerRunner = vi.fn();
    const dockerRunner = vi.fn(async (args: readonly string[]): Promise<CodexProbeDockerResult> => {
      if (args[0] === 'image' && args[1] === 'inspect') {
        return { ok: true, exitCode: 0, stdout: validSha, stderr: '' };
      }
      if (args[0] === 'run' && args.includes('--version')) {
        return { ok: true, exitCode: 0, stdout: 'codex-cli 0.172.0', stderr: '' };
      }
      if (args[0] === 'network' && args[1] === 'create') {
        return { ok: true, exitCode: 0, stdout: 'netid', stderr: '' };
      }
      if (args[0] === 'network' && args[1] === 'inspect') {
        return {
          ok: true,
          exitCode: 0,
          stdout: JSON.stringify([
            { Internal: true, IPAM: { Config: [{ Gateway: '172.30.0.1' }] } },
          ]),
          stderr: '',
        };
      }
      if (args[0] === 'run' && args.includes('-d')) {
        return { ok: true, exitCode: 0, stdout: 'relayid', stderr: '' };
      }
      if (args[0] === 'network' && args[1] === 'connect') {
        return { ok: true, exitCode: 0, stdout: '', stderr: '' };
      }
      if (args[0] === 'inspect') {
        return { ok: true, exitCode: 0, stdout: '172.30.0.2', stderr: '' };
      }
      if (args[0] === 'run' && args.some((a) => a.includes('socket.create_connection'))) {
        return {
          ok: true,
          exitCode: 0,
          stdout: JSON.stringify({
            internet_1111_53: 'BLOCKED:OSError',
            internet_8888_443: 'BLOCKED:OSError',
            internal_gw_0_upstream: 'BLOCKED:OSError',
            internal_gw_0_proxy: 'BLOCKED:OSError',
            host_gateway_direct: 'REACHABLE',
            host_gateway_direct_proxy: 'BLOCKED:OSError',
            models_valid_sentinel: 200,
            disallowed_path_files: 403,
            invalid_sentinel_401: 401,
          }),
          stderr: '',
        };
      }
      return { ok: true, exitCode: 0, stdout: '', stderr: '' };
    });

    const res = await runLiveCodexProbe(
      {
        listenHost: '127.0.0.1',
        dockerRunner,
        containerRunner,
      },
      validLiveEnv,
    );

    expect(res.executed).toBe(true);
    expect(containerRunner).not.toHaveBeenCalled();
    expect(res.evidence?.isolationVerified).toBe(false);
    expect(res.evidence?.paidRequests).toBe(0);
    expect(res.evidence?.conclusiveZeroUnknown).toBe(false);
    expect(res.lifecycle?.start).toBe('unknown');
    expect(res.lifecycle?.usage).toBe('unknown');
    expect(res.lifecycle?.cancel).toBe('unknown');
  });

  it('F-009: buildHardenedCodexDockerArgs enforces Linux UID > 0, single /workspace mount, and mandatory CODEX_HOME tmpfs', () => {
    expect(() =>
      buildHardenedCodexDockerArgs({
        image: 'sha256:' + 'b'.repeat(64),
        networkName: 'net-1',
        containerName: 'cnt-1',
        sessionId: 'sess-1',
        runId: 'run-1',
        workspaceDir: '/tmp/ws',
        sentinelToken: 'sentinel',
        codexArgs: ['exec', '--version'],
        platform: 'linux',
        linuxUserSpec: undefined,
      }),
    ).toThrow(/non-root/);

    expect(() =>
      buildHardenedCodexDockerArgs({
        image: 'sha256:' + 'b'.repeat(64),
        networkName: 'net-1',
        containerName: 'cnt-1',
        sessionId: 'sess-1',
        runId: 'run-1',
        workspaceDir: '/tmp/ws',
        sentinelToken: 'sentinel',
        codexArgs: ['exec', '--version'],
        platform: 'linux',
        linuxUserSpec: '0:0',
      }),
    ).toThrow(/UID must be strictly > 0/);

    const args = buildHardenedCodexDockerArgs({
      image: 'sha256:' + 'b'.repeat(64),
      networkName: 'net-1',
      containerName: 'cnt-1',
      sessionId: 'sess-1',
      runId: 'run-1',
      workspaceDir: '/tmp/ws',
      sentinelToken: 'sentinel',
      codexArgs: ['exec', '--version'],
      platform: 'linux',
      linuxUserSpec: '1000:1000',
    });

    expect(args).toContain('--user');
    expect(args).toContain('1000:1000');
    expect(args).toContain('/tmp:rw,noexec,nosuid,size=64m');
    expect(args).toContain('/var/lib/codex-home:rw,nosuid,size=64m');
    expect(args).toContain('HOME=/tmp');
    expect(args).toContain('CODEX_HOME=/var/lib/codex-home');
    const bindMounts = args.filter((_, i) => i > 0 && args[i - 1] === '-v');
    expect(bindMounts).toEqual(['/tmp/ws:/workspace:rw']);
  });

  it('F-010: rejects unapproved image tags, aborts on failed image inspect before proxy/network, and runs containers via verified sha256 digest', async () => {
    expect(() =>
      resolveLiveCodexProbeConfig({}, { ...validLiveEnv, OPC_CODEX_SANDBOX_IMAGE: 'ubuntu:latest' }),
    ).toThrow(/approved/);

    // Failed image inspect aborts before creating proxy or networks
    const failingInspectRunner = vi.fn(async () => ({
      ok: false,
      exitCode: 1,
      stdout: '',
      stderr: 'Error: No such image',
    }));
    await expect(
      runLiveCodexProbe(
        {
          listenHost: '127.0.0.1',
          dockerRunner: failingInspectRunner,
        },
        validLiveEnv,
      ),
    ).rejects.toThrow(/SHA-256 digest/);
    expect(failingInspectRunner).toHaveBeenCalledTimes(1);

    // Passing run uses verified sha256 digest on --version and all live containers
    const verifiedDigest = `sha256:${'c'.repeat(64)}`;
    const launchedImages: string[] = [];
    const dockerRunner = vi.fn(async (args: readonly string[]): Promise<CodexProbeDockerResult> => {
      if (args[0] === 'image' && args[1] === 'inspect') {
        return { ok: true, exitCode: 0, stdout: verifiedDigest, stderr: '' };
      }
      if (args[0] === 'run' && args.includes('--version')) {
        launchedImages.push(args[args.indexOf('--version') - 1]!);
        return { ok: true, exitCode: 0, stdout: 'codex-cli 0.172.0', stderr: '' };
      }
      if (args[0] === 'network' && args[1] === 'create') {
        return { ok: true, exitCode: 0, stdout: 'netid', stderr: '' };
      }
      if (args[0] === 'network' && args[1] === 'inspect') {
        return {
          ok: true,
          exitCode: 0,
          stdout: JSON.stringify([
            {
              Driver: 'bridge',
              Internal: true,
              EnableIPv6: false,
              Options: { 'com.docker.network.bridge.inhibit_ipv4': 'true' },
              IPAM: { Config: [{ Subnet: '172.30.0.0/16' }] },
            },
          ]),
          stderr: '',
        };
      }
      if (args[0] === 'inspect') {
        return { ok: true, exitCode: 0, stdout: '172.30.0.2', stderr: '' };
      }
      if (args[0] === 'run' && args.some((a) => a.includes('socket.create_connection'))) {
        return {
          ok: true,
          exitCode: 0,
          stdout: JSON.stringify({
            internet_1111_53: 'BLOCKED:OSError',
            internet_8888_443: 'BLOCKED:OSError',
            internal_subnet_gw_0_upstream: 'BLOCKED:OSError',
            internal_subnet_gw_0_proxy: 'BLOCKED:OSError',
            host_gateway_direct: 'BLOCKED:OSError',
            host_gateway_direct_proxy: 'BLOCKED:OSError',
            models_valid_sentinel: 200,
            disallowed_path_files: 403,
            invalid_sentinel_401: 401,
          }),
          stderr: '',
        };
      }
      return { ok: true, exitCode: 0, stdout: '', stderr: '' };
    });
    const containerRunner = vi.fn(
      async (req: HardenedCodexContainerRunRequest): Promise<SpawnedCodexResult> => {
        launchedImages.push(req.image);
        return {
          exitCode: 1,
          stdout: '',
          stderr: 'simulated fail',
          durationMs: 10,
          observedRunningState: false,
          cancelled: false,
          terminationReason: 'exited',
          statusInspectErrors: 0,
          sawActiveOperationBeforeCancel: false,
          positiveDeathConfirmed: true,
        };
      },
    );

    const runRes = await runLiveCodexProbe(
      { listenHost: '127.0.0.1', dockerRunner, containerRunner },
      validLiveEnv,
    );
    expect(runRes.evidence?.image).toBe(DEFAULT_CODEX_SANDBOX_IMAGE);
    expect(runRes.evidence?.imageDigest).toBe(verifiedDigest);
    expect(launchedImages.length).toBeGreaterThanOrEqual(2);
    expect(launchedImages.every((img) => img === verifiedDigest)).toBe(true);
  });

  it('F-011: readContainedWorkspaceFile enforces regular-file/symlink/maxBytes bounds and unconfirmed death skips workspace readback & deletion', async () => {
    const tempWs = await mkdtemp(join(tmpdir(), 'opc-f011-ws-'));
    const outsideDir = await mkdtemp(join(tmpdir(), 'opc-f011-out-'));
    try {
      await writeFile(join(tempWs, 'small.txt'), 'ok-123', 'utf8');
      await writeFile(join(tempWs, 'big.txt'), 'x'.repeat(200), 'utf8');
      await mkdir(join(tempWs, 'subdir'));
      await writeFile(join(outsideDir, 'secret.txt'), 'outside', 'utf8');
      await symlink(outsideDir, join(tempWs, 'dir-link'), process.platform === 'win32' ? 'junction' : 'dir');

      const okRead = await readContainedWorkspaceFile(tempWs, 'small.txt', 64);
      expect(okRead.content.toString('utf8')).toBe('ok-123');

      await expect(readContainedWorkspaceFile(tempWs, 'subdir')).rejects.toThrow(/regular file/);
      await expect(readContainedWorkspaceFile(tempWs, 'big.txt', 50)).rejects.toThrow(/maxBytes/);
      await expect(readContainedWorkspaceFile(tempWs, 'dir-link/secret.txt')).rejects.toThrow(/Symlink/);

      // Unconfirmed death in runLiveCodexProbe skips workspace readback & rm()
      const verifiedDigest = `sha256:${'d'.repeat(64)}`;
      let sp1WsCaptured = '';
      const dockerRunner = vi.fn(async (args: readonly string[]): Promise<CodexProbeDockerResult> => {
        if (args[0] === 'image' && args[1] === 'inspect') {
          return { ok: true, exitCode: 0, stdout: verifiedDigest, stderr: '' };
        }
        if (args[0] === 'run' && args.includes('--version')) {
          return { ok: true, exitCode: 0, stdout: 'codex-cli 0.172.0', stderr: '' };
        }
        if (args[0] === 'network' && args[1] === 'inspect') {
          return {
            ok: true,
            exitCode: 0,
            stdout: JSON.stringify([
              {
                Driver: 'bridge',
                Internal: true,
                EnableIPv6: false,
                Options: { 'com.docker.network.bridge.inhibit_ipv4': 'true' },
                IPAM: { Config: [{ Subnet: '172.30.0.0/16' }] },
              },
            ]),
            stderr: '',
          };
        }
        if (args[0] === 'inspect') {
          return { ok: true, exitCode: 0, stdout: '172.30.0.2', stderr: '' };
        }
        if (args[0] === 'run' && args.some((a) => a.includes('socket.create_connection'))) {
          return {
            ok: true,
            exitCode: 0,
            stdout: JSON.stringify({
              internet_1111_53: 'BLOCKED:OSError',
              internet_8888_443: 'BLOCKED:OSError',
              internal_subnet_gw_0_upstream: 'BLOCKED:OSError',
              internal_subnet_gw_0_proxy: 'BLOCKED:OSError',
              host_gateway_direct: 'BLOCKED:OSError',
              host_gateway_direct_proxy: 'BLOCKED:OSError',
              models_valid_sentinel: 200,
              disallowed_path_files: 403,
              invalid_sentinel_401: 401,
            }),
            stderr: '',
          };
        }
        return { ok: true, exitCode: 0, stdout: '', stderr: '' };
      });
      const containerRunner = vi.fn(
        async (req: HardenedCodexContainerRunRequest): Promise<SpawnedCodexResult> => {
          if (req.subProbeId === 'subprobe-1-core-lifecycle') {
            sp1WsCaptured = req.workspaceDir;
            await writeFile(join(req.workspaceDir, 'probe-artifact.txt'), 'OPC_PROBE_OK_v1\n', 'utf8');
            await writeFile(join(req.workspaceDir, '.opc-last-msg.txt'), 'DONE\n', 'utf8');
            return {
              exitCode: 0,
              stdout: `${JSON.stringify({ type: 'thread.started', thread_id: 'thr_zombie' })}\n${JSON.stringify({ type: 'turn.completed' })}`,
              stderr: '',
              durationMs: 10,
              observedRunningState: true,
              cancelled: false,
              terminationReason: 'exited',
              statusInspectErrors: 0,
              sawActiveOperationBeforeCancel: false,
              positiveDeathConfirmed: false,
            };
          }
          return {
            exitCode: 1,
            stdout: '',
            stderr: '',
            durationMs: 10,
            observedRunningState: false,
            cancelled: true,
            terminationReason: 'cancelled_by_trigger',
            statusInspectErrors: 0,
            sawActiveOperationBeforeCancel: true,
            positiveDeathConfirmed: true,
          };
        },
      );

      const probeRes = await runLiveCodexProbe(
        { listenHost: '127.0.0.1', dockerRunner, containerRunner },
        validLiveEnv,
      );
      expect(probeRes.lifecycle?.artifacts).toBe('unknown');
      expect(probeRes.evidence?.leakedTempDirs).toBeGreaterThanOrEqual(1);
      expect(existsSync(sp1WsCaptured)).toBe(true);
      await rm(sp1WsCaptured, { recursive: true, force: true }).catch(() => undefined);
    } finally {
      await rm(tempWs, { recursive: true, force: true });
      await rm(outsideDir, { recursive: true, force: true });
    }
  });

  it('F-012: deriveUsageClassificationInputs supports 0 output tokens, enforces exact native===proxy match, and marks omitted vs mismatch accurately', () => {
    expect(
      deriveUsageClassificationInputs({
        completedCleanly: true,
        billingUnresolved: false,
        sp1Ledger: {
          billingUnresolved: false,
          paidRequestCount: 1,
          settledPaidRequestCount: 1,
          activeReservedMicroUsd: '0',
          worstCaseHeldMicroUsd: '0',
          inputTokens: 100,
          outputTokens: 0,
        },
        nativeUsage: { inputTokens: 100, outputTokens: 0 },
      }),
    ).toEqual({
      usageNativeTelemetryReconciled: true,
      usageDeterministicCompletionOmittedNativeFields: false,
    });

    expect(
      deriveUsageClassificationInputs({
        completedCleanly: true,
        billingUnresolved: false,
        sp1Ledger: {
          billingUnresolved: false,
          paidRequestCount: 1,
          settledPaidRequestCount: 1,
          activeReservedMicroUsd: '0',
          worstCaseHeldMicroUsd: '0',
          inputTokens: 100,
          outputTokens: 10,
        },
        nativeUsage: { inputTokens: 100, outputTokens: 11 },
      }),
    ).toEqual({
      usageNativeTelemetryReconciled: false,
      usageDeterministicCompletionOmittedNativeFields: false,
    });

    expect(
      deriveUsageClassificationInputs({
        completedCleanly: true,
        billingUnresolved: false,
        sp1Ledger: {
          billingUnresolved: false,
          paidRequestCount: 1,
          settledPaidRequestCount: 1,
          activeReservedMicroUsd: '0',
          worstCaseHeldMicroUsd: '0',
          inputTokens: 100,
          outputTokens: 10,
        },
        nativeUsage: undefined,
      }),
    ).toEqual({
      usageNativeTelemetryReconciled: false,
      usageDeterministicCompletionOmittedNativeFields: true,
    });
  });

  it('F-013 & Bonus: enforces terminationReason, empirical resume/cancel/status rules, no fabricated threadId, and CLI --report-path parsing', async () => {
    // Pure resume/checkpoint outcomes
    expect(
      deriveResumeAndCheckpointOutcome({
        sp1CompletedCleanly: true,
        sp1DeathConfirmed: true,
        sp1ThreadId: 'thr_1',
        ephemeralWorkspaceHasCheckpoint: false,
        sp2Result: {
          exitCode: 0,
          stdout: '',
          stderr: '',
          terminationReason: 'exited',
          positiveDeathConfirmed: true,
        },
        sp2Jsonl: { threadId: 'thr_1', turnCompleted: true, turnFailed: false },
        billingUnresolved: false,
      }),
    ).toMatchObject({
      checkpointVerifiedAbsentInEphemeralContainer: true,
      resumeDeterministicAcrossEphemeralContainers: true,
      resumeVerifiedFailedAcrossEphemeralContainers: false,
    });

    expect(
      deriveResumeAndCheckpointOutcome({
        sp1CompletedCleanly: true,
        sp1DeathConfirmed: true,
        sp1ThreadId: 'thr_1',
        ephemeralWorkspaceHasCheckpoint: false,
        sp2Result: {
          exitCode: 1,
          stdout: '',
          stderr: 'thread/resume failed: no rollout found for thread id thr_1',
          terminationReason: 'exited',
          positiveDeathConfirmed: true,
        },
        sp2Jsonl: { turnCompleted: false, turnFailed: false },
        billingUnresolved: false,
      }),
    ).toMatchObject({
      resumeDeterministicAcrossEphemeralContainers: false,
      resumeVerifiedFailedAcrossEphemeralContainers: true,
    });

    // Generic error -> unknown (not false unsupported)
    expect(
      deriveResumeAndCheckpointOutcome({
        sp1CompletedCleanly: true,
        sp1DeathConfirmed: true,
        sp1ThreadId: 'thr_1',
        ephemeralWorkspaceHasCheckpoint: false,
        sp2Result: {
          exitCode: 1,
          stdout: '',
          stderr: 'connection reset by peer',
          terminationReason: 'exited',
          positiveDeathConfirmed: true,
        },
        sp2Jsonl: { turnCompleted: false, turnFailed: false },
        billingUnresolved: false,
      }),
    ).toMatchObject({
      resumeDeterministicAcrossEphemeralContainers: false,
      resumeVerifiedFailedAcrossEphemeralContainers: false,
    });

    // Pure cancel outcomes: timeout -> unknown, proxyInFlightAborted=0 -> unknown
    expect(
      deriveCancelOutcome({
        sp3Result: {
          terminationReason: 'timed_out',
          sawActiveOperationBeforeCancel: true,
          positiveDeathConfirmed: true,
        },
        postCancelLeakExists: false,
        cancelUnresolvedInFlightSpend: false,
        proxyInFlightAborted: 1,
      }).cancelPositiveDeathConfirmed,
    ).toBe(false);

    expect(
      deriveCancelOutcome({
        sp3Result: {
          terminationReason: 'cancelled_by_trigger',
          sawActiveOperationBeforeCancel: true,
          positiveDeathConfirmed: true,
        },
        postCancelLeakExists: false,
        cancelUnresolvedInFlightSpend: false,
        proxyInFlightAborted: 0,
      }).cancelUpstreamCleanOrAborted,
    ).toBe(false);

    // Orchestration test: missing threadId skips SP-2, inspect error -> status='unknown', timeout -> cancel='unknown'
    const verifiedDigest = `sha256:${'e'.repeat(64)}`;
    const subProbesRun: string[] = [];
    const dockerRunner = vi.fn(async (args: readonly string[]): Promise<CodexProbeDockerResult> => {
      if (args[0] === 'image' && args[1] === 'inspect') {
        return { ok: true, exitCode: 0, stdout: verifiedDigest, stderr: '' };
      }
      if (args[0] === 'run' && args.includes('--version')) {
        return { ok: true, exitCode: 0, stdout: 'codex-cli 0.172.0', stderr: '' };
      }
      if (args[0] === 'network' && args[1] === 'inspect') {
        return {
          ok: true,
          exitCode: 0,
          stdout: JSON.stringify([
            {
              Driver: 'bridge',
              Internal: true,
              EnableIPv6: false,
              Options: { 'com.docker.network.bridge.inhibit_ipv4': 'true' },
              IPAM: { Config: [{ Subnet: '172.30.0.0/16' }] },
            },
          ]),
          stderr: '',
        };
      }
      if (args[0] === 'inspect') {
        return { ok: true, exitCode: 0, stdout: '172.30.0.2', stderr: '' };
      }
      if (args[0] === 'run' && args.some((a) => a.includes('socket.create_connection'))) {
        return {
          ok: true,
          exitCode: 0,
          stdout: JSON.stringify({
            internet_1111_53: 'BLOCKED:OSError',
            internet_8888_443: 'BLOCKED:OSError',
            internal_subnet_gw_0_upstream: 'BLOCKED:OSError',
            internal_subnet_gw_0_proxy: 'BLOCKED:OSError',
            host_gateway_direct: 'BLOCKED:OSError',
            host_gateway_direct_proxy: 'BLOCKED:OSError',
            models_valid_sentinel: 200,
            disallowed_path_files: 403,
            invalid_sentinel_401: 401,
          }),
          stderr: '',
        };
      }
      return { ok: true, exitCode: 0, stdout: '', stderr: '' };
    });
    const containerRunner = vi.fn(
      async (req: HardenedCodexContainerRunRequest): Promise<SpawnedCodexResult> => {
        subProbesRun.push(req.subProbeId);
        if (req.subProbeId === 'subprobe-1-core-lifecycle') {
          return {
            exitCode: 0,
            stdout: [
              JSON.stringify({ type: 'turn.started' }),
              JSON.stringify({ type: 'turn.completed' }),
            ].join('\n'),
            stderr: '',
            durationMs: 10,
            observedRunningState: true,
            cancelled: false,
            terminationReason: 'exited',
            statusInspectErrors: 2,
            sawActiveOperationBeforeCancel: false,
            positiveDeathConfirmed: true,
          };
        }
        return {
          exitCode: null,
          stdout: '',
          stderr: '',
          durationMs: 10,
          observedRunningState: true,
          cancelled: true,
          terminationReason: 'timed_out',
          statusInspectErrors: 0,
          sawActiveOperationBeforeCancel: true,
          positiveDeathConfirmed: true,
        };
      },
    );

    const probeOutcome = await runLiveCodexProbe(
      { listenHost: '127.0.0.1', dockerRunner, containerRunner },
      validLiveEnv,
    );
    expect(subProbesRun).not.toContain('subprobe-2-checkpoint-resume');
    expect(probeOutcome.lifecycle?.status).toBe('unknown');
    expect(probeOutcome.lifecycle?.resume).toBe('unknown');
    expect(probeOutcome.lifecycle?.cancel).toBe('unknown');

    // Bonus: resolveCliReportPath
    expect(resolveCliReportPath(['--report-path=test-results/custom.md'], {})).toBe(
      'test-results/custom.md',
    );
    expect(resolveCliReportPath(['--report-path', 'test-results/custom2.md'], {})).toBe(
      'test-results/custom2.md',
    );
    expect(resolveCliReportPath([], { OPC_PHASE0_REPORT_PATH: 'test-results/env.md' })).toBe(
      'test-results/env.md',
    );
    expect(resolveCliReportPath([], {})).toBeUndefined();
  });

  it('F-002 (Round 3): fails closed when offline --version check fails or liveProbe.lifecycle.health !== supported with 0 paid requests', async () => {
    const validSha = `sha256:${'f'.repeat(64)}`;
    const networkOrRelayCalled: string[] = [];
    childProcessMocks.execFileCustom.mockImplementation(async (bin: string, args: readonly string[]) => {
      if (bin === 'git' && args[0] === '--version') {
        return { stdout: 'git version 2.50.0\n', stderr: '' };
      }
      if (bin === 'git' && args.includes('worktree')) {
        return { stdout: 'worktree d:/Project/OPC\nHEAD abcdef\n', stderr: '' };
      }
      if (bin === 'docker' && args[0] === 'image' && args[1] === 'inspect') {
        return { stdout: validSha, stderr: '' };
      }
      if (bin === 'docker' && args[0] === 'run' && args.includes('--version')) {
        throw Object.assign(new Error('codex binary corrupted'), {
          code: 127,
          stdout: '',
          stderr: 'exec format error',
        });
      }
      if (bin === 'docker') {
        networkOrRelayCalled.push(args.join(' '));
      }
      throw new Error(`Unexpected command: ${bin} ${args.join(' ')}`);
    });

    const fetchSpy = vi.fn();
    const versionFailResult = await runCodingCliProbe('d:/Project/OPC', { fetchFn: fetchSpy }, {
      env: validLiveEnv,
      locateExecutableFn: vi.fn(async () => undefined),
    });
    expect(versionFailResult.status).toBe('FAILED');
    const codexFailEntry = versionFailResult.runtimes.find((r) => r.cli === 'codex');
    expect(codexFailEntry?.availability).toBe('unsupported');
    expect(codexFailEntry?.detail).toContain('offline --version health check');
    expect(networkOrRelayCalled).toHaveLength(0);
    expect(fetchSpy).not.toHaveBeenCalled();

    // Defense-in-depth: injected runLiveCodexProbeFn returning isolationVerified=true & health='unsupported'
    const injectedHealthFail = await runCodingCliProbe('d:/Project/OPC', undefined, {
      env: validLiveEnv,
      runLiveCodexProbeFn: async () => ({
        executed: true,
        version: 'unavailable',
        lifecycle: {
          start: 'supported',
          status: 'supported',
          events: 'supported',
          checkpoint: 'unsupported',
          resume: 'unsupported',
          cancel: 'supported',
          artifacts: 'supported',
          usage: 'supported',
          health: 'unsupported',
          cleanup: 'supported',
        },
        evidence: {
          probeSessionId: 'blk-e04-health-fail',
          executedAt: '2026-12-11T00:00:00.000Z',
          durationMs: 10,
          image: DEFAULT_CODEX_SANDBOX_IMAGE,
          imageDigest: validSha,
          codexVersion: 'unavailable',
          model: 'codex/gpt-6.2-sol',
          upstreamBaseUrl: 'http://127.0.0.1:3425/v1',
          sessionBudgetMicroUsd: '5000000',
          subProbeBudgetMicroUsd: '2000000',
          maxRequests: 10,
          isolationVerified: true,
          isolationDetail: '{}',
          totalRequests: 1,
          paidRequests: 0,
          totalInputTokens: 0,
          totalOutputTokens: 0,
          settledMicroUsd: '0',
          worstCaseHeldMicroUsd: '0',
          billingUnresolved: false,
          orphanContainersRemaining: 0,
          leakedTempDirs: 0,
          unresolvedCapabilities: [],
          conclusiveZeroUnknown: true,
          subProbes: [],
          capabilitiesDetail: [],
        },
      }),
    });
    expect(injectedHealthFail.status).toBe('FAILED');
    expect(injectedHealthFail.runtimes.find((r) => r.cli === 'codex')?.availability).toBe('unsupported');
  });

  it('F-003 (Round 3): rejects multi-choice and server-side context/tool expansion with 400 UNSUPPORTED_REQUEST_SHAPE and 0 upstream calls while allowing codex local tools', async () => {
    let upstreamCalls = 0;
    const proxy = new CodexProbeMeteredProxy({
      upstreamBaseUrl: 'http://127.0.0.1:3425/v1',
      realApiKey: 'sk-f003-shape',
      defaultModel: 'codex/gpt-6.2-sol',
      sessionBudgetMicroUsd: 5_000_000n as never,
      subProbeBudgetMicroUsd: 2_000_000n as never,
      maxRequests: 25,
      listenHost: '127.0.0.1',
      fetchFn: async (input) => {
        upstreamCalls += 1;
        const url = typeof input === 'string' ? input : input.toString();
        if (url.endsWith('/responses')) {
          return new Response(
            JSON.stringify({
              id: 'resp_ok',
              status: 'completed',
              usage: { input_tokens: 10, output_tokens: 2 },
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }
        return new Response(
          JSON.stringify({
            id: 'chat_ok',
            choices: [{ message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
            usage: { prompt_tokens: 10, completion_tokens: 2 },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      },
    });

    const { port, sentinelToken } = await proxy.start();
    try {
      const base = `http://127.0.0.1:${port}`;
      const headers = {
        Authorization: `Bearer ${sentinelToken}`,
        'Content-Type': 'application/json',
      };

      const rejectedChatBodies = [
        { model: 'codex/gpt-6.2-sol', messages: [], n: 2 },
        { model: 'codex/gpt-6.2-sol', messages: [], best_of: 2 },
        { model: 'codex/gpt-6.2-sol', messages: [], web_search_options: {} },
        { model: 'codex/gpt-6.2-sol', messages: [], prediction: { type: 'content', content: 'x' } },
        { model: 'codex/gpt-6.2-sol', messages: [], tools: [{ type: 'web_search' }] },
      ];
      for (const body of rejectedChatBodies) {
        const res = await fetch(`${base}/v1/chat/completions`, {
          method: 'POST',
          headers,
          body: JSON.stringify(body),
        });
        expect(res.status).toBe(400);
        const errJson = (await res.json()) as { error: { code: string } };
        expect(errJson.error.code).toBe('UNSUPPORTED_REQUEST_SHAPE');
      }

      const rejectedResponsesBodies = [
        { model: 'codex/gpt-6.2-sol', input: 'x', previous_response_id: 'resp_prev' },
        { model: 'codex/gpt-6.2-sol', input: 'x', conversation: 'conv_1' },
        { model: 'codex/gpt-6.2-sol', input: 'x', prompt: { id: 'pmpt_1' } },
        { model: 'codex/gpt-6.2-sol', input: 'x', background: true },
        { model: 'codex/gpt-6.2-sol', input: 'x', tools: 'not-array' },
        { model: 'codex/gpt-6.2-sol', input: 'x', tools: [{ type: 'web_search' }] },
        { model: 'codex/gpt-6.2-sol', input: 'x', tools: [{ type: 'web_search_preview' }] },
        { model: 'codex/gpt-6.2-sol', input: 'x', tools: [{ type: 'file_search' }] },
        { model: 'codex/gpt-6.2-sol', input: 'x', tools: [{ type: 'code_interpreter' }] },
        { model: 'codex/gpt-6.2-sol', input: 'x', tools: [{ type: 'mcp' }] },
        { model: 'codex/gpt-6.2-sol', input: 'x', tools: [{ type: 'image_generation' }] },
        { model: 'codex/gpt-6.2-sol', input: 'x', tools: [{ type: 'computer_use_preview' }] },
      ];
      for (const body of rejectedResponsesBodies) {
        const res = await fetch(`${base}/v1/responses`, {
          method: 'POST',
          headers,
          body: JSON.stringify(body),
        });
        expect(res.status).toBe(400);
        const errJson = (await res.json()) as { error: { code: string } };
        expect(errJson.error.code).toBe('UNSUPPORTED_REQUEST_SHAPE');
      }
      expect(upstreamCalls).toBe(0);

      // Allowed local tools & single-choice pass cleanly
      const allowedResponses = await fetch(`${base}/v1/responses`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          model: 'codex/gpt-6.2-sol',
          input: 'run ls',
          background: false,
          tools: [
            { type: 'function', name: 'exec_command' },
            { type: 'local_shell' },
            { type: 'shell' },
            { type: 'exec_command' },
            { type: 'custom' },
            { type: 'apply_patch' },
          ],
        }),
      });
      expect(allowedResponses.status).toBe(200);

      const allowedChat = await fetch(`${base}/v1/chat/completions`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          model: 'codex/gpt-6.2-sol',
          messages: [{ role: 'user', content: 'hi' }],
          n: 1,
          best_of: 1,
          tools: [{ type: 'function', function: { name: 'exec_command', parameters: {} } }],
        }),
      });
      expect(allowedChat.status).toBe(200);
      expect(upstreamCalls).toBe(2);
    } finally {
      await proxy.close();
    }
  });

  it('F-006 (Round 3): enforces blank-line SSE framing, chat cross-frame integrity, and Responses JSON status checks', async () => {
    const unterminatedCompleted =
      'event: response.completed\ndata: {"type":"response.completed","response":{"usage":{"input_tokens":50,"output_tokens":5}}}';
    expect(
      parseUpstreamUsageFromBody(unterminatedCompleted, 'text/event-stream', '/responses'),
    ).toBeUndefined();
    expect(
      parseUpstreamUsageFromBody(unterminatedCompleted, 'text/event-stream', '/responses', {
        allowUnterminatedTail: false,
        streamCompleted: false,
      }),
    ).toBeUndefined();

    // Chat SSE: usage in chunk 1 (no finish_reason), followed by delta + finish_reason: stop in chunk 2 (no usage, no [DONE])
    const crossFrameChatSse = [
      'data: {"choices":[{"delta":{"content":"hi"},"finish_reason":null}],"usage":{"prompt_tokens":10,"completion_tokens":2}}\n\n',
      'data: {"choices":[{"delta":{"content":"!"},"finish_reason":"stop"}]}\n\n',
    ].join('');
    expect(
      parseUpstreamUsageFromBody(crossFrameChatSse, 'text/event-stream', '/chat/completions'),
    ).toBeUndefined();

    // Chat SSE: valid OpenAI include_usage final chunk after finish_reason + [DONE]
    const validIncludeUsageChatSse = [
      'data: {"choices":[{"delta":{"content":"hi"},"finish_reason":null}]}\n\n',
      'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\n',
      'data: {"choices":[],"usage":{"prompt_tokens":18,"completion_tokens":4}}\n\n',
      'data: [DONE]\n\n',
    ].join('');
    expect(
      parseUpstreamUsageFromBody(validIncludeUsageChatSse, 'text/event-stream', '/chat/completions', {
        allowUnterminatedTail: false,
        streamCompleted: false,
      }),
    ).toEqual({ inputTokens: 18, outputTokens: 4 });

    // Responses JSON missing status or non-completed/incomplete status -> undefined
    expect(
      parseUpstreamUsageFromBody(
        JSON.stringify({ id: 'resp_missing_status', usage: { input_tokens: 10, output_tokens: 1 } }),
        'application/json',
        '/responses',
      ),
    ).toBeUndefined();
    expect(
      parseUpstreamUsageFromBody(
        JSON.stringify({ id: 'resp_failed', status: 'failed', usage: { input_tokens: 10, output_tokens: 1 } }),
        'application/json',
        '/responses',
      ),
    ).toBeUndefined();

    // 1. Live proxy: client disconnect after unterminated SSE frame (missing \n\n) -> locks billingUnresolved
    const encoder = new TextEncoder();
    const proxyPartialDisconnect = new CodexProbeMeteredProxy({
      upstreamBaseUrl: 'http://127.0.0.1:3425/v1',
      realApiKey: 'sk-f006-r3',
      defaultModel: 'codex/gpt-6.2-sol',
      sessionBudgetMicroUsd: 5_000_000n as never,
      subProbeBudgetMicroUsd: 2_000_000n as never,
      maxRequests: 5,
      listenHost: '127.0.0.1',
      fetchFn: async (_input, init) => {
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(
              encoder.encode(
                `event: response.completed\ndata: ${JSON.stringify({
                  type: 'response.completed',
                  response: {
                    id: 'resp_unterminated',
                    status: 'completed',
                    usage: { input_tokens: 100, output_tokens: 5 },
                  },
                })}\n`,
              ),
            );
            init?.signal?.addEventListener('abort', () => {
              try {
                controller.error(new Error('aborted'));
              } catch {
                // ignore
              }
            });
          },
        });
        return new Response(stream, {
          status: 200,
          headers: { 'content-type': 'text/event-stream' },
        });
      },
    });
    const startedPD = await proxyPartialDisconnect.start();
    try {
      const ac = new AbortController();
      const res = await fetch(`http://127.0.0.1:${startedPD.port}/v1/responses`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${startedPD.sentinelToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ model: 'codex/gpt-6.2-sol', input: 'partial' }),
        signal: ac.signal,
      });
      const reader = res.body!.getReader();
      await reader.read();
      ac.abort();
      await reader.cancel().catch(() => undefined);
      await proxyPartialDisconnect.waitForInFlightIdle(2_000);
      const tel = proxyPartialDisconnect.getTelemetry();
      expect(tel.billingUnresolved).toBe(true);
      expect(BigInt(tel.worstCaseHeldMicroUsd)).toBeGreaterThan(0n);
      expect(tel.settledMicroUsd).toBe('0');
    } finally {
      await proxyPartialDisconnect.close();
    }

    // 2. Live proxy: client disconnect after complete \n\n-delimited response.completed -> settles cleanly
    const proxyCleanDisconnect = new CodexProbeMeteredProxy({
      upstreamBaseUrl: 'http://127.0.0.1:3425/v1',
      realApiKey: 'sk-f006-r3-ok',
      defaultModel: 'codex/gpt-6.2-sol',
      sessionBudgetMicroUsd: 5_000_000n as never,
      subProbeBudgetMicroUsd: 2_000_000n as never,
      maxRequests: 5,
      listenHost: '127.0.0.1',
      fetchFn: async (_input, init) => {
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(
              encoder.encode(
                `event: response.completed\ndata: ${JSON.stringify({
                  type: 'response.completed',
                  response: {
                    id: 'resp_complete_frame',
                    status: 'completed',
                    usage: { input_tokens: 100, output_tokens: 5 },
                  },
                })}\n\n`,
              ),
            );
            init?.signal?.addEventListener('abort', () => {
              try {
                controller.error(new Error('aborted'));
              } catch {
                // ignore
              }
            });
          },
        });
        return new Response(stream, {
          status: 200,
          headers: { 'content-type': 'text/event-stream' },
        });
      },
    });
    const startedCD = await proxyCleanDisconnect.start();
    try {
      const ac = new AbortController();
      const res = await fetch(`http://127.0.0.1:${startedCD.port}/v1/responses`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${startedCD.sentinelToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ model: 'codex/gpt-6.2-sol', input: 'complete' }),
        signal: ac.signal,
      });
      const reader = res.body!.getReader();
      await reader.read();
      ac.abort();
      await reader.cancel().catch(() => undefined);
      await proxyCleanDisconnect.waitForInFlightIdle(2_000);
      const tel = proxyCleanDisconnect.getTelemetry();
      expect(tel.billingUnresolved).toBe(false);
      expect(tel.settledMicroUsd).toBe('250');
    } finally {
      await proxyCleanDisconnect.close();
    }

    // 3. Live proxy: Chat Completions SSE cross-frame mismatch & Responses JSON missing/failed status lock billingUnresolved
    for (const scenario of ['chat-cross-frame', 'resp-missing-status', 'resp-failed-status'] as const) {
      const p = new CodexProbeMeteredProxy({
        upstreamBaseUrl: 'http://127.0.0.1:3425/v1',
        realApiKey: 'sk-f006-r3-scn',
        defaultModel: 'codex/gpt-6.2-sol',
        sessionBudgetMicroUsd: 5_000_000n as never,
        subProbeBudgetMicroUsd: 2_000_000n as never,
        maxRequests: 5,
        listenHost: '127.0.0.1',
        fetchFn: async () => {
          if (scenario === 'chat-cross-frame') {
            return new Response(crossFrameChatSse, {
              status: 200,
              headers: { 'content-type': 'text/event-stream' },
            });
          }
          if (scenario === 'resp-missing-status') {
            return new Response(
              JSON.stringify({ id: 'r1', usage: { input_tokens: 10, output_tokens: 2 } }),
              { status: 200, headers: { 'content-type': 'application/json' } },
            );
          }
          return new Response(
            JSON.stringify({ id: 'r2', status: 'failed', usage: { input_tokens: 10, output_tokens: 2 } }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        },
      });
      const s = await p.start();
      try {
        const endpoint = scenario === 'chat-cross-frame' ? '/v1/chat/completions' : '/v1/responses';
        const res = await fetch(`http://127.0.0.1:${s.port}${endpoint}`, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${s.sentinelToken}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ model: 'codex/gpt-6.2-sol', input: 'test', messages: [] }),
        });
        expect(res.status).toBe(200);
        await res.text();
        const tel = p.getTelemetry();
        expect(tel.billingUnresolved).toBe(true);
        expect(BigInt(tel.worstCaseHeldMicroUsd)).toBeGreaterThan(0n);
      } finally {
        await p.close();
      }
    }
  });

  it('F-007 (Round 3): emits only host-selected constant response headers and strips secrets from upstream headers', async () => {
    const realSecret = 'sk-secret-header-leak-check-12345';
    let headerMode: 'sse' | 'json' | 'other' = 'sse';
    const upstream = createServer((_req, res) => {
      if (headerMode === 'sse') {
        res.writeHead(200, {
          'content-type': `text/event-stream; boundary=${realSecret}`,
          'cache-control': `no-cache, x=${realSecret}`,
          'x-debug': realSecret,
        });
        res.end(
          `event: response.completed\ndata: ${JSON.stringify({
            type: 'response.completed',
            response: { status: 'completed', usage: { input_tokens: 10, output_tokens: 2 } },
          })}\n\n`,
        );
        return;
      }
      if (headerMode === 'json') {
        res.writeHead(200, {
          'content-type': `application/problem+json; token=${realSecret}`,
          'cache-control': `public, max-age=999, x=${realSecret}`,
          'x-debug': realSecret,
        });
        res.end(
          JSON.stringify({
            status: 'completed',
            usage: { input_tokens: 10, output_tokens: 2 },
          }),
        );
        return;
      }
      res.writeHead(200, {
        'content-type': `text/plain; x=${realSecret}`,
        'cache-control': `max-age=60, leak=${realSecret}`,
        'x-debug': realSecret,
      });
      res.end('ok');
    });
    await new Promise<void>((r) => upstream.listen(0, '127.0.0.1', () => r()));
    const upAddr = upstream.address();
    const upPort = typeof upAddr === 'object' && upAddr ? upAddr.port : 0;

    const proxy = new CodexProbeMeteredProxy({
      upstreamBaseUrl: `http://127.0.0.1:${upPort}/v1`,
      realApiKey: realSecret,
      defaultModel: 'codex/gpt-6.2-sol',
      sessionBudgetMicroUsd: 5_000_000n as never,
      subProbeBudgetMicroUsd: 2_000_000n as never,
      maxRequests: 10,
      listenHost: '127.0.0.1',
    });
    const { port, sentinelToken } = await proxy.start();
    try {
      const checkHeaders = (res: Response, expectedCt: string, expectedCc: string): void => {
        expect(res.headers.get('content-type')).toBe(expectedCt);
        expect(res.headers.get('cache-control')).toBe(expectedCc);
        expect(res.headers.get('x-debug')).toBeNull();
        for (const [key, value] of res.headers.entries()) {
          expect(`${key}:${value}`).not.toContain(realSecret);
        }
      };

      headerMode = 'sse';
      const sseRes = await fetch(`http://127.0.0.1:${port}/v1/responses`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${sentinelToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ model: 'codex/gpt-6.2-sol', input: 'hi' }),
      });
      await sseRes.text();
      checkHeaders(sseRes, 'text/event-stream; charset=utf-8', 'no-cache');

      headerMode = 'json';
      const jsonRes = await fetch(`http://127.0.0.1:${port}/v1/responses`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${sentinelToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ model: 'codex/gpt-6.2-sol', input: 'hi' }),
      });
      await jsonRes.text();
      checkHeaders(jsonRes, 'application/json; charset=utf-8', 'no-store');

      headerMode = 'other';
      const otherRes = await fetch(`http://127.0.0.1:${port}/v1/models`, {
        headers: { Authorization: `Bearer ${sentinelToken}` },
      });
      await otherRes.text();
      checkHeaders(otherRes, 'application/octet-stream', 'no-store');
    } finally {
      await proxy.close();
      await new Promise<void>((r) => upstream.close(() => r()));
    }
  });

  it('F-008 (Round 3): refuses plain --internal fallback and fails closed on unhardened bridge topology or ECONNREFUSED', async () => {
    const validSha = `sha256:${'a'.repeat(64)}`;
    const networkCreateCalls: string[][] = [];
    const containerRunner = vi.fn();

    // 1. docker network create refuses hardened --opt flags -> fails closed immediately (no plain --internal fallback)
    const createFailDocker = vi.fn(async (args: readonly string[]): Promise<CodexProbeDockerResult> => {
      if (args[0] === 'image' && args[1] === 'inspect') {
        return { ok: true, exitCode: 0, stdout: validSha, stderr: '' };
      }
      if (args[0] === 'run' && args.includes('--version')) {
        return { ok: true, exitCode: 0, stdout: 'codex-cli 0.172.0', stderr: '' };
      }
      if (args[0] === 'network' && args[1] === 'create') {
        networkCreateCalls.push([...args]);
        return { ok: false, exitCode: 1, stdout: '', stderr: 'unsupported driver option' };
      }
      return { ok: true, exitCode: 0, stdout: '', stderr: '' };
    });

    const netFailOutcome = await runLiveCodexProbe(
      { listenHost: '127.0.0.1', dockerRunner: createFailDocker, containerRunner },
      validLiveEnv,
    );
    expect(netFailOutcome.executed).toBe(true);
    expect(netFailOutcome.lifecycle?.health).toBe('supported');
    expect(netFailOutcome.evidence?.coreLaunchFailed).toBe(true);
    expect(netFailOutcome.evidence?.launchFailureDetail).toContain(
      'Failed to create hardened internal Docker network',
    );
    expect(netFailOutcome.evidence?.isolationVerified).toBe(false);
    expect(netFailOutcome.evidence?.paidRequests).toBe(0);
    expect(networkCreateCalls).toHaveLength(1);
    expect(networkCreateCalls[0]).toContain('com.docker.network.bridge.inhibit_ipv4=true');
    expect(networkCreateCalls[0]).toContain('com.docker.network.enable_ipv6=false');
    expect(containerRunner).not.toHaveBeenCalled();

    // 2. Inspect missing inhibit_ipv4=true, EnableIPv6: true, Gateway present, or REFUSED:ConnectionRefusedError -> 0 paid calls
    const negativeCases: Array<{
      readonly name: string;
      readonly netInspect: unknown[];
      readonly isoOut: Record<string, unknown>;
    }> = [
      {
        name: 'missing inhibit_ipv4',
        netInspect: [{ Driver: 'bridge', Internal: true, EnableIPv6: false, Options: {} }],
        isoOut: {
          internet_1111_53: 'BLOCKED:OSError',
          internet_8888_443: 'BLOCKED:OSError',
          host_gateway_direct: 'BLOCKED:OSError',
          host_gateway_direct_proxy: 'BLOCKED:OSError',
          models_valid_sentinel: 200,
          disallowed_path_files: 403,
          invalid_sentinel_401: 401,
        },
      },
      {
        name: 'EnableIPv6 true',
        netInspect: [
          {
            Driver: 'bridge',
            Internal: true,
            EnableIPv6: true,
            Options: { 'com.docker.network.bridge.inhibit_ipv4': 'true' },
          },
        ],
        isoOut: {
          internet_1111_53: 'BLOCKED:OSError',
          internet_8888_443: 'BLOCKED:OSError',
          host_gateway_direct: 'BLOCKED:OSError',
          host_gateway_direct_proxy: 'BLOCKED:OSError',
          models_valid_sentinel: 200,
          disallowed_path_files: 403,
          invalid_sentinel_401: 401,
        },
      },
      {
        name: 'Gateway present',
        netInspect: [
          {
            Driver: 'bridge',
            Internal: true,
            EnableIPv6: false,
            Options: { 'com.docker.network.bridge.inhibit_ipv4': 'true' },
            IPAM: { Config: [{ Subnet: '172.30.0.0/16', Gateway: '172.30.0.1' }] },
          },
        ],
        isoOut: {
          internet_1111_53: 'BLOCKED:OSError',
          internet_8888_443: 'BLOCKED:OSError',
          internal_gw_0_upstream: 'BLOCKED:OSError',
          internal_gw_0_proxy: 'BLOCKED:OSError',
          internal_subnet_gw_0_upstream: 'BLOCKED:OSError',
          internal_subnet_gw_0_proxy: 'BLOCKED:OSError',
          host_gateway_direct: 'BLOCKED:OSError',
          host_gateway_direct_proxy: 'BLOCKED:OSError',
          models_valid_sentinel: 200,
          disallowed_path_files: 403,
          invalid_sentinel_401: 401,
        },
      },
      {
        name: 'REFUSED:ConnectionRefusedError',
        netInspect: [
          {
            Driver: 'bridge',
            Internal: true,
            EnableIPv6: false,
            Options: { 'com.docker.network.bridge.inhibit_ipv4': 'true' },
            IPAM: { Config: [{ Subnet: '192.168.48.0/20' }] },
          },
        ],
        isoOut: {
          internet_1111_53: 'BLOCKED:OSError',
          internet_8888_443: 'BLOCKED:OSError',
          internal_subnet_gw_0_upstream: 'REFUSED:ConnectionRefusedError',
          internal_subnet_gw_0_proxy: 'BLOCKED:OSError',
          host_gateway_direct: 'BLOCKED:OSError',
          host_gateway_direct_proxy: 'BLOCKED:OSError',
          models_valid_sentinel: 200,
          disallowed_path_files: 403,
          invalid_sentinel_401: 401,
        },
      },
    ];

    for (const c of negativeCases) {
      const dockerRunner = vi.fn(async (args: readonly string[]): Promise<CodexProbeDockerResult> => {
        if (args[0] === 'image' && args[1] === 'inspect') {
          return { ok: true, exitCode: 0, stdout: validSha, stderr: '' };
        }
        if (args[0] === 'run' && args.includes('--version')) {
          return { ok: true, exitCode: 0, stdout: 'codex-cli 0.172.0', stderr: '' };
        }
        if (args[0] === 'network' && args[1] === 'inspect') {
          return { ok: true, exitCode: 0, stdout: JSON.stringify(c.netInspect), stderr: '' };
        }
        if (args[0] === 'inspect') {
          return { ok: true, exitCode: 0, stdout: '172.30.0.2', stderr: '' };
        }
        if (args[0] === 'run' && args.some((a) => a.includes('socket.create_connection'))) {
          return { ok: true, exitCode: 0, stdout: JSON.stringify(c.isoOut), stderr: '' };
        }
        return { ok: true, exitCode: 0, stdout: '', stderr: '' };
      });
      const res = await runLiveCodexProbe(
        { listenHost: '127.0.0.1', dockerRunner, containerRunner },
        validLiveEnv,
      );
      expect(res.evidence?.isolationVerified, c.name).toBe(false);
      expect(res.evidence?.paidRequests, c.name).toBe(0);
      expect(containerRunner).not.toHaveBeenCalled();
    }
  });

  it('F-011 (Round 3): runHardenedCodexContainer bounds stalled Docker CLI child wait and fails closed without hanging', async () => {
    const tempWs = await mkdtemp(join(tmpdir(), 'opc-f011-stalled-'));
    try {
      const fakeChild = createFakeChildProcess();
      const spawnFn = vi.fn(() => fakeChild) as unknown as typeof import('node:child_process').spawn;
      const dockerRun = vi.fn(async (args: readonly string[]): Promise<CodexProbeDockerResult> => {
        if (args[0] === 'rm') {
          return { ok: false, exitCode: 1, stdout: '', stderr: 'daemon unavailable' };
        }
        if (args[0] === 'ps') {
          return { ok: false, exitCode: 1, stdout: '', stderr: 'daemon unavailable' };
        }
        return { ok: true, exitCode: 0, stdout: '', stderr: '' };
      });

      const started = Date.now();
      const result = await runHardenedCodexContainer({
        subProbeId: 'subprobe-1-core-lifecycle',
        image: `sha256:${'e'.repeat(64)}`,
        networkName: 'net-stalled',
        containerName: 'cnt-stalled',
        sessionId: 'sess-stalled',
        runId: 'run-stalled',
        workspaceDir: tempWs,
        sentinelToken: 'sentinel-stalled',
        hostProxyPort: 12345,
        containerProxyBaseUrl: 'http://127.0.0.1:18080/v1',
        codexArgs: ['exec', '--version'],
        timeoutMs: 40,
        childCloseGraceMs: 40,
        dockerRun,
        spawnFn,
      });
      const elapsed = Date.now() - started;

      expect(elapsed).toBeLessThan(2_000);
      expect(fakeChild.kill).toHaveBeenCalledWith('SIGKILL');
      expect(result.exitCode).toBeNull();
      expect(result.positiveDeathConfirmed).toBe(false);
      expect(result.terminationReason).toBe('timed_out');
    } finally {
      await rm(tempWs, { recursive: true, force: true });
    }
  });

  it('F-012 (Round 3): requires settledPaidRequestCount === paidRequestCount and zero activeReserved/worstCaseHeld and drains in-flight proxy handlers', async () => {
    expect(
      deriveUsageClassificationInputs({
        completedCleanly: true,
        billingUnresolved: false,
        sp1Ledger: {
          billingUnresolved: false,
          paidRequestCount: 2,
          settledPaidRequestCount: 1,
          activeReservedMicroUsd: '50000',
          worstCaseHeldMicroUsd: '0',
          inputTokens: 100,
          outputTokens: 10,
        },
        nativeUsage: { inputTokens: 100, outputTokens: 10 },
      }),
    ).toEqual({
      usageNativeTelemetryReconciled: false,
      usageDeterministicCompletionOmittedNativeFields: false,
    });

    let releaseUpstream!: () => void;
    const gate = new Promise<void>((r) => {
      releaseUpstream = r;
    });
    const proxy = new CodexProbeMeteredProxy({
      upstreamBaseUrl: 'http://127.0.0.1:3425/v1',
      realApiKey: 'sk-f012-drain',
      defaultModel: 'codex/gpt-6.2-sol',
      sessionBudgetMicroUsd: 5_000_000n as never,
      subProbeBudgetMicroUsd: 2_000_000n as never,
      maxRequests: 5,
      listenHost: '127.0.0.1',
      fetchFn: async () => {
        await gate;
        return new Response(
          JSON.stringify({
            id: 'resp_drain',
            status: 'completed',
            usage: { input_tokens: 40, output_tokens: 5 },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      },
    });
    const { port, sentinelToken } = await proxy.start();
    try {
      proxy.setActiveSubProbe('subprobe-1-core-lifecycle');
      const reqPromise = fetch(`http://127.0.0.1:${port}/v1/responses`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${sentinelToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ model: 'codex/gpt-6.2-sol', input: 'drain' }),
      }).then((r) => r.text());

      await new Promise((r) => setTimeout(r, 30));
      setTimeout(releaseUpstream, 30);
      const drained = await proxy.waitForInFlightIdle(2_000);
      await reqPromise;
      expect(drained).toBe(true);
      const sp1 = proxy.getTelemetry().subProbes.find((s) => s.subProbeId === 'subprobe-1-core-lifecycle');
      expect(sp1?.paidRequestCount).toBe(1);
      expect(sp1?.settledPaidRequestCount).toBe(1);
      expect(sp1?.activeReservedMicroUsd).toBe('0');
    } finally {
      await proxy.close();
    }
  });

  it('F-013 (Round 3): enforces exact threadId + rollout absence diagnostic on resume and dispatches fetch BEFORE cancel abort', async () => {
    expect(
      deriveResumeAndCheckpointOutcome({
        sp1CompletedCleanly: true,
        sp1DeathConfirmed: true,
        sp1ThreadId: 'thr_1',
        ephemeralWorkspaceHasCheckpoint: false,
        sp2Result: {
          exitCode: 0,
          stdout: '',
          stderr: '',
          terminationReason: 'exited',
          positiveDeathConfirmed: true,
        },
        sp2Jsonl: { turnCompleted: true, turnFailed: false },
        billingUnresolved: false,
      }),
    ).toMatchObject({
      resumeDeterministicAcrossEphemeralContainers: false,
      resumeVerifiedFailedAcrossEphemeralContainers: false,
    });

    expect(
      deriveResumeAndCheckpointOutcome({
        sp1CompletedCleanly: true,
        sp1DeathConfirmed: true,
        sp1ThreadId: 'thr_1',
        ephemeralWorkspaceHasCheckpoint: false,
        sp2Result: {
          exitCode: 0,
          stdout: '',
          stderr: '',
          terminationReason: 'exited',
          positiveDeathConfirmed: true,
        },
        sp2Jsonl: { threadId: 'thr_other', turnCompleted: true, turnFailed: false },
        billingUnresolved: false,
      }),
    ).toMatchObject({
      resumeDeterministicAcrossEphemeralContainers: false,
      resumeVerifiedFailedAcrossEphemeralContainers: false,
    });

    expect(
      deriveResumeAndCheckpointOutcome({
        sp1CompletedCleanly: true,
        sp1DeathConfirmed: true,
        sp1ThreadId: 'thr_1',
        ephemeralWorkspaceHasCheckpoint: false,
        sp2Result: {
          exitCode: 0,
          stdout: '',
          stderr: '',
          terminationReason: 'exited',
          positiveDeathConfirmed: true,
        },
        sp2Jsonl: { threadId: 'thr_1', turnCompleted: true, turnFailed: false },
        billingUnresolved: false,
      }),
    ).toMatchObject({
      resumeDeterministicAcrossEphemeralContainers: true,
      resumeVerifiedFailedAcrossEphemeralContainers: false,
    });

    expect(
      deriveResumeAndCheckpointOutcome({
        sp1CompletedCleanly: true,
        sp1DeathConfirmed: true,
        sp1ThreadId: 'thr_1',
        ephemeralWorkspaceHasCheckpoint: false,
        sp2Result: {
          exitCode: 1,
          stdout: '',
          stderr: 'docker: command not found',
          terminationReason: 'exited',
          positiveDeathConfirmed: true,
        },
        sp2Jsonl: { turnCompleted: false, turnFailed: false },
        billingUnresolved: false,
      }),
    ).toMatchObject({
      resumeDeterministicAcrossEphemeralContainers: false,
      resumeVerifiedFailedAcrossEphemeralContainers: false,
    });

    expect(
      deriveResumeAndCheckpointOutcome({
        sp1CompletedCleanly: true,
        sp1DeathConfirmed: true,
        sp1ThreadId: 'thr_1',
        ephemeralWorkspaceHasCheckpoint: false,
        sp2Result: {
          exitCode: 1,
          stdout: '',
          stderr: 'Error: thread/resume: thread/resume failed: no rollout found for thread id thr_1 (code -32600)',
          terminationReason: 'exited',
          positiveDeathConfirmed: true,
        },
        sp2Jsonl: { turnCompleted: false, turnFailed: false },
        billingUnresolved: false,
      }),
    ).toMatchObject({
      resumeDeterministicAcrossEphemeralContainers: false,
      resumeVerifiedFailedAcrossEphemeralContainers: true,
    });

    // Live-proxy cancellation test: fetchFn IS called BEFORE cancel abort, signal aborts, billingUnresolved=true, cancel='unknown'
    const verifiedDigest = `sha256:${'f'.repeat(64)}`;
    let fetchFnCalls = 0;
    let observedFetchSignalAborted = false;
    const dockerRunner = vi.fn(async (args: readonly string[]): Promise<CodexProbeDockerResult> => {
      if (args[0] === 'image' && args[1] === 'inspect') {
        return { ok: true, exitCode: 0, stdout: verifiedDigest, stderr: '' };
      }
      if (args[0] === 'run' && args.includes('--version')) {
        return { ok: true, exitCode: 0, stdout: 'codex-cli 0.172.0', stderr: '' };
      }
      if (args[0] === 'network' && args[1] === 'inspect') {
        return {
          ok: true,
          exitCode: 0,
          stdout: JSON.stringify([
            {
              Driver: 'bridge',
              Internal: true,
              EnableIPv6: false,
              Options: { 'com.docker.network.bridge.inhibit_ipv4': 'true' },
              IPAM: { Config: [{ Subnet: '172.30.0.0/16' }] },
            },
          ]),
          stderr: '',
        };
      }
      if (args[0] === 'inspect') {
        return { ok: true, exitCode: 0, stdout: '172.30.0.2', stderr: '' };
      }
      if (args[0] === 'run' && args.some((a) => a.includes('socket.create_connection'))) {
        return {
          ok: true,
          exitCode: 0,
          stdout: JSON.stringify({
            internet_1111_53: 'BLOCKED:OSError',
            internet_8888_443: 'BLOCKED:OSError',
            internal_subnet_gw_0_upstream: 'BLOCKED:OSError',
            internal_subnet_gw_0_proxy: 'BLOCKED:OSError',
            host_gateway_direct: 'BLOCKED:OSError',
            host_gateway_direct_proxy: 'BLOCKED:OSError',
            models_valid_sentinel: 200,
            disallowed_path_files: 403,
            invalid_sentinel_401: 401,
          }),
          stderr: '',
        };
      }
      return { ok: true, exitCode: 0, stdout: '', stderr: '' };
    });

    const encoder = new TextEncoder();
    const fetchFn = vi.fn(async (_input: string | URL | Request, init?: RequestInit) => {
      fetchFnCalls += 1;
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(
            encoder.encode(
              `event: response.created\ndata: ${JSON.stringify({
                type: 'response.created',
                response: { id: 'resp_sp3_cancel', status: 'in_progress' },
              })}\n\n`,
            ),
          );
          init?.signal?.addEventListener('abort', () => {
            observedFetchSignalAborted = init.signal?.aborted === true;
            try {
              controller.error(new Error('transport-aborted'));
            } catch {
              // ignore
            }
          });
        },
      });
      return new Response(stream, {
        status: 200,
        headers: { 'content-type': 'text/event-stream' },
      });
    });

    const containerRunner = vi.fn(
      async (req: HardenedCodexContainerRunRequest): Promise<SpawnedCodexResult> => {
        if (req.subProbeId === 'subprobe-1-core-lifecycle') {
          return {
            exitCode: 0,
            stdout: JSON.stringify({ type: 'turn.completed' }),
            stderr: '',
            durationMs: 10,
            observedRunningState: true,
            cancelled: false,
            terminationReason: 'exited',
            statusInspectErrors: 0,
            sawActiveOperationBeforeCancel: false,
            positiveDeathConfirmed: true,
          };
        }
        return await new Promise<SpawnedCodexResult>((resolveSp3) => {
          const onCancel = (): void => {
            req.onCancelTriggered?.();
            resolveSp3({
              exitCode: null,
              stdout: '',
              stderr: '',
              durationMs: 15,
              observedRunningState: true,
              cancelled: true,
              terminationReason: 'cancelled_by_trigger',
              statusInspectErrors: 0,
              sawActiveOperationBeforeCancel: true,
              positiveDeathConfirmed: true,
              cancelTimeToDeathMs: 5,
              cancelPositiveDeathConfirmed: true,
            });
          };
          if (req.cancelSignal?.aborted) {
            onCancel();
          } else {
            req.cancelSignal?.addEventListener('abort', onCancel, { once: true });
          }
          void fetch(`http://127.0.0.1:${req.hostProxyPort}/v1/responses`, {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${req.sentinelToken}`,
              'Content-Type': 'application/json',
            },
            body: JSON.stringify({ model: 'codex/gpt-6.2-sol', input: 'cancel-live' }),
          }).catch(() => undefined);
        });
      },
    );

    const probeOutcome = await runLiveCodexProbe(
      {
        listenHost: '127.0.0.1',
        cancelOnPaidRequestStart: true,
        fetchFn,
        dockerRunner,
        containerRunner,
      },
      validLiveEnv,
    );
    expect(fetchFnCalls).toBe(1);
    expect(observedFetchSignalAborted).toBe(true);
    const sp3Ledger = probeOutcome.evidence?.subProbes.find(
      (s) => s.subProbeId === 'subprobe-3-cancel',
    );
    expect(sp3Ledger?.abortedRequests).toBe(1);
    expect(sp3Ledger?.paidReceiptConfirmedAborts).toBe(1);
    expect(sp3Ledger?.billingUnresolved).toBe(true);
    expect(BigInt(sp3Ledger?.worstCaseHeldMicroUsd ?? '0')).toBeGreaterThan(0n);
    expect(probeOutcome.lifecycle?.cancel).toBe('unknown');
  });

  it('F-014 (Round 3): bounds paid/unpaid upstream reads, rejects oversized SSE lines incrementally, and honors downstream backpressure', async () => {
    const tracker = new IncrementalSseUsageTracker('/responses', 128);
    expect(
      tracker.push('event: response.output_text.delta\ndata: {"delta":"small"}\n\n'),
    ).toBe(true);
    expect(tracker.push(`data: ${'x'.repeat(200)}\n`)).toBe(false);
    expect(tracker.exceededLineLimit).toBe(true);
    expect(tracker.finalize({ streamCompleted: true, allowUnterminatedTail: true })).toBeUndefined();

    // Oversized paid upstream response exceeding maxResponseBytes aborts upstream promptly & locks billingUnresolved
    let paidChunksPulled = 0;
    let paidUpstreamAborted = false;
    const encoder = new TextEncoder();
    const proxyPaidOversize = new CodexProbeMeteredProxy({
      upstreamBaseUrl: 'http://127.0.0.1:3425/v1',
      realApiKey: 'sk-f014-paid-limit',
      defaultModel: 'codex/gpt-6.2-sol',
      sessionBudgetMicroUsd: 5_000_000n as never,
      subProbeBudgetMicroUsd: 2_000_000n as never,
      maxRequests: 5,
      maxResponseBytes: 2048,
      listenHost: '127.0.0.1',
      fetchFn: async (_input, init) => {
        init?.signal?.addEventListener('abort', () => {
          paidUpstreamAborted = true;
        });
        const stream = new ReadableStream<Uint8Array>({
          pull(controller) {
            if (paidChunksPulled >= 100) {
              controller.close();
              return;
            }
            paidChunksPulled += 1;
            controller.enqueue(encoder.encode(`data: {"chunk":"${'a'.repeat(500)}"}\n\n`));
          },
        });
        return new Response(stream, {
          status: 200,
          headers: { 'content-type': 'text/event-stream' },
        });
      },
    });
    const startedPaidOver = await proxyPaidOversize.start();
    try {
      const res = await fetch(`http://127.0.0.1:${startedPaidOver.port}/v1/responses`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${startedPaidOver.sentinelToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ model: 'codex/gpt-6.2-sol', input: 'oversize' }),
      });
      await res.text().catch(() => undefined);
      await proxyPaidOversize.waitForInFlightIdle(2_000);
      expect(paidUpstreamAborted).toBe(true);
      expect(paidChunksPulled).toBeLessThan(15);
      const tel = proxyPaidOversize.getTelemetry();
      expect(tel.billingUnresolved).toBe(true);
      expect(tel.billingUnresolvedReason).toContain(
        'Upstream response exceeded proxy size limit before authoritative settlement',
      );
      expect(BigInt(tel.worstCaseHeldMicroUsd)).toBeGreaterThan(0n);
      expect(tel.settledMicroUsd).toBe('0');
    } finally {
      await proxyPaidOversize.close();
    }

    // Oversized unpaid /v1/models exceeding maxResponseBytes aborts upstream cleanly without billingUnresolved
    let unpaidChunksPulled = 0;
    let unpaidUpstreamAborted = false;
    const proxyUnpaidOversize = new CodexProbeMeteredProxy({
      upstreamBaseUrl: 'http://127.0.0.1:3425/v1',
      realApiKey: 'sk-f014-unpaid-limit',
      defaultModel: 'codex/gpt-6.2-sol',
      sessionBudgetMicroUsd: 5_000_000n as never,
      subProbeBudgetMicroUsd: 2_000_000n as never,
      maxRequests: 5,
      maxResponseBytes: 2048,
      listenHost: '127.0.0.1',
      fetchFn: async (_input, init) => {
        init?.signal?.addEventListener('abort', () => {
          unpaidUpstreamAborted = true;
        });
        const stream = new ReadableStream<Uint8Array>({
          pull(controller) {
            if (unpaidChunksPulled >= 100) {
              controller.close();
              return;
            }
            unpaidChunksPulled += 1;
            controller.enqueue(encoder.encode('m'.repeat(512)));
          },
        });
        return new Response(stream, {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      },
    });
    const startedUnpaidOver = await proxyUnpaidOversize.start();
    try {
      const res = await fetch(`http://127.0.0.1:${startedUnpaidOver.port}/v1/models`, {
        headers: { Authorization: `Bearer ${startedUnpaidOver.sentinelToken}` },
      });
      await res.text().catch(() => undefined);
      await proxyUnpaidOversize.waitForInFlightIdle(2_000);
      expect(unpaidUpstreamAborted).toBe(true);
      expect(unpaidChunksPulled).toBeLessThan(15);
      expect(proxyUnpaidOversize.getTelemetry().billingUnresolved).toBe(false);
    } finally {
      await proxyUnpaidOversize.close();
    }

    // Slow downstream consumer backpressure pauses upstream ReadableStream pulls until drained
    let bpPulls = 0;
    const totalBpDataChunks = 64;
    const chunkPayloadStr = 'b'.repeat(128 * 1024);
    const proxyBackpressure = new CodexProbeMeteredProxy({
      upstreamBaseUrl: 'http://127.0.0.1:3425/v1',
      realApiKey: 'sk-f014-bp',
      defaultModel: 'codex/gpt-6.2-sol',
      sessionBudgetMicroUsd: 5_000_000n as never,
      subProbeBudgetMicroUsd: 2_000_000n as never,
      maxRequests: 5,
      maxResponseBytes: 16 * 1024 * 1024,
      listenHost: '127.0.0.1',
      fetchFn: async () => {
        const stream = new ReadableStream<Uint8Array>(
          {
            pull(controller) {
              if (bpPulls < totalBpDataChunks) {
                bpPulls += 1;
                controller.enqueue(
                  encoder.encode(
                    `event: response.output_text.delta\ndata: {"delta":"${chunkPayloadStr}"}\n\n`,
                  ),
                );
                return;
              }
              controller.enqueue(
                encoder.encode(
                  `event: response.completed\ndata: ${JSON.stringify({
                    type: 'response.completed',
                    response: { status: 'completed', usage: { input_tokens: 20, output_tokens: 4 } },
                  })}\n\n`,
                ),
              );
              controller.close();
            },
          },
          { highWaterMark: 1 },
        );
        return new Response(stream, {
          status: 200,
          headers: { 'content-type': 'text/event-stream' },
        });
      },
    });
    const startedBp = await proxyBackpressure.start();
    try {
      const pullsWhilePaused = await new Promise<number>((resolveBp, rejectBp) => {
        const req = httpRequest(
          {
            hostname: '127.0.0.1',
            port: startedBp.port,
            path: '/v1/responses',
            method: 'POST',
            headers: {
              Authorization: `Bearer ${startedBp.sentinelToken}`,
              'Content-Type': 'application/json',
            },
          },
          (clientRes) => {
            clientRes.pause();
            let pausedPullSnapshot = 0;
            setTimeout(() => {
              pausedPullSnapshot = bpPulls;
              clientRes.resume();
            }, 120);
            clientRes.on('data', () => {
              // drain chunks
            });
            clientRes.on('end', () => resolveBp(pausedPullSnapshot));
            clientRes.on('error', rejectBp);
          },
        );
        req.on('error', rejectBp);
        req.end(JSON.stringify({ model: 'codex/gpt-6.2-sol', input: 'bp-test' }));
      });

      await proxyBackpressure.waitForInFlightIdle(2_000);
      expect(pullsWhilePaused).toBeLessThan(totalBpDataChunks);
      expect(bpPulls).toBe(totalBpDataChunks);
      const bpTel = proxyBackpressure.getTelemetry();
      expect(bpTel.billingUnresolved).toBe(false);
      expect(bpTel.totalInputTokens).toBe(20);
      expect(bpTel.totalOutputTokens).toBe(4);
    } finally {
      await proxyBackpressure.close();
    }
  });
});

describe('Phase 2 Final Polish (Audit 1 F-002/F-003/F-006/F-013/F-015 & Audit 2 CLI F-002/F-003)', () => {
  const validLiveEnv: Record<string, string> = {
    OPC_PROBE_ALLOW_LIVE_CODEX: '1',
    OPC_MODEL_BASE_URL: 'http://127.0.0.1:3425/v1',
    OPC_MODEL_API_KEY: 'sk-real-host-key',
    OPC_CODEX_PROBE_SESSION_BUDGET_USD: '5.00',
    OPC_CODEX_PROBE_SUBPROBE_BUDGET_USD: '2.00',
    OPC_CODEX_PROBE_MAX_REQUESTS: '10',
  };

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('Audit 1 F-015: rejects null-prototype / non-string tool or item types with 400 and keeps proxy alive', async () => {
    let upstreamCalls = 0;
    const proxy = new CodexProbeMeteredProxy({
      upstreamBaseUrl: 'http://127.0.0.1:3425/v1',
      realApiKey: 'sk-f015-test',
      defaultModel: 'codex/gpt-6.2-sol',
      sessionBudgetMicroUsd: 5_000_000n as never,
      subProbeBudgetMicroUsd: 2_000_000n as never,
      maxRequests: 10,
      listenHost: '127.0.0.1',
      fetchFn: async () => {
        upstreamCalls += 1;
        return new Response(JSON.stringify({ data: [{ id: 'codex/gpt-6.2-sol' }] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      },
    });

    const { port, sentinelToken } = await proxy.start();
    try {
      const base = `http://127.0.0.1:${port}`;
      const headers = {
        Authorization: `Bearer ${sentinelToken}`,
        'Content-Type': 'application/json',
      };

      const poisonToolPayload = JSON.stringify({
        model: 'codex/gpt-6.2-sol',
        tools: [{ type: { toString: null, valueOf: null } }],
      });

      const respRes = await fetch(`${base}/v1/responses`, {
        method: 'POST',
        headers,
        body: poisonToolPayload,
      });
      expect(respRes.status).toBe(400);
      const respErr = (await respRes.json()) as { error: { code: string; message: string } };
      expect(respErr.error.message).toBe('Tool entry "type" must be a string.');

      const chatRes = await fetch(`${base}/v1/chat/completions`, {
        method: 'POST',
        headers,
        body: poisonToolPayload,
      });
      expect(chatRes.status).toBe(400);
      const chatErr = (await chatRes.json()) as { error: { code: string; message: string } };
      expect(chatErr.error.message).toBe('Tool entry "type" must be a string.');

      const poisonInputRes = await fetch(`${base}/v1/responses`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          model: 'codex/gpt-6.2-sol',
          input: [{ type: { toString: null, valueOf: null } }],
        }),
      });
      expect(poisonInputRes.status).toBe(400);

      const poisonMsgPartRes = await fetch(`${base}/v1/chat/completions`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          model: 'codex/gpt-6.2-sol',
          messages: [
            { role: 'user', content: [{ type: { toString: null, valueOf: null }, text: 'hi' }] },
          ],
        }),
      });
      expect(poisonMsgPartRes.status).toBe(400);

      expect(upstreamCalls).toBe(0);

      // Proxy must remain alive and responsive after malformed payloads
      const modelsRes = await fetch(`${base}/v1/models`, {
        headers: { Authorization: `Bearer ${sentinelToken}` },
      });
      expect(modelsRes.status).toBe(200);
      expect(upstreamCalls).toBe(1);
    } finally {
      await proxy.close();
    }
  });

  it('Audit 1 F-006: requires blank-line SSE framing on BOTH clean upstream EOF and downstream disconnect', async () => {
    const unterminatedSse =
      'event: response.completed\ndata: {"type":"response.completed","response":{"status":"completed","usage":{"input_tokens":100,"output_tokens":5}}}';
    const terminatedSse = `${unterminatedSse}\n\n`;
    const encoder = new TextEncoder();

    const runScenario = async (payload: string, disconnectEarly: boolean) => {
      const proxy = new CodexProbeMeteredProxy({
        upstreamBaseUrl: 'http://127.0.0.1:3425/v1',
        realApiKey: 'sk-f006-sse-framing',
        defaultModel: 'codex/gpt-6.2-sol',
        sessionBudgetMicroUsd: 5_000_000n as never,
        subProbeBudgetMicroUsd: 2_000_000n as never,
        maxRequests: 5,
        listenHost: '127.0.0.1',
        fetchFn: async (_input, init) => {
          const stream = new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(encoder.encode(payload));
              if (!disconnectEarly) {
                controller.close();
              } else {
                init?.signal?.addEventListener('abort', () => {
                  try {
                    controller.error(new Error('aborted'));
                  } catch {
                    // ignore
                  }
                });
              }
            },
          });
          return new Response(stream, {
            status: 200,
            headers: { 'content-type': 'text/event-stream' },
          });
        },
      });
      const { port, sentinelToken } = await proxy.start();
      try {
        const ac = new AbortController();
        const res = await fetch(`http://127.0.0.1:${port}/v1/responses`, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${sentinelToken}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ model: 'codex/gpt-6.2-sol', input: 'sse-framing' }),
          ...(disconnectEarly ? { signal: ac.signal } : {}),
        });
        expect(res.status).toBe(200);
        if (disconnectEarly) {
          const reader = res.body!.getReader();
          await reader.read();
          ac.abort();
          await reader.cancel().catch(() => undefined);
        } else {
          await res.text();
        }
        await proxy.waitForInFlightIdle(2_000);
        return proxy.getTelemetry();
      } finally {
        await proxy.close();
      }
    };

    // Unterminated SSE (no trailing blank line, both 0 newlines and 1 newline) MUST lock billingUnresolved on BOTH clean EOF & disconnect
    const eofUnterminated = await runScenario(unterminatedSse, false);
    expect(eofUnterminated.billingUnresolved).toBe(true);
    expect(BigInt(eofUnterminated.worstCaseHeldMicroUsd)).toBeGreaterThan(0n);
    expect(eofUnterminated.settledMicroUsd).toBe('0');

    const eofSingleNewline = await runScenario(`${unterminatedSse}\n`, false);
    expect(eofSingleNewline.billingUnresolved).toBe(true);
    expect(BigInt(eofSingleNewline.worstCaseHeldMicroUsd)).toBeGreaterThan(0n);
    expect(eofSingleNewline.settledMicroUsd).toBe('0');

    const disconnectUnterminated = await runScenario(unterminatedSse, true);
    expect(disconnectUnterminated.billingUnresolved).toBe(true);
    expect(BigInt(disconnectUnterminated.worstCaseHeldMicroUsd)).toBeGreaterThan(0n);
    expect(disconnectUnterminated.settledMicroUsd).toBe('0');

    // Same body WITH trailing \n\n settles cleanly on BOTH clean EOF & disconnect
    const eofTerminated = await runScenario(terminatedSse, false);
    expect(eofTerminated.billingUnresolved).toBe(false);
    expect(eofTerminated.worstCaseHeldMicroUsd).toBe('0');
    expect(eofTerminated.settledMicroUsd).toBe('250');

    const disconnectTerminated = await runScenario(terminatedSse, true);
    expect(disconnectTerminated.billingUnresolved).toBe(false);
    expect(disconnectTerminated.worstCaseHeldMicroUsd).toBe('0');
    expect(disconnectTerminated.settledMicroUsd).toBe('250');
  });

  it('Audit 1 F-002: carries confirmed SP-1 hardened container launch failure through runCodingCliProbe with status=FAILED and preserved capability evidence', async () => {
    childProcessMocks.execFileCustom.mockImplementation(async (bin: string, args: readonly string[]) => {
      if (bin === 'git' && args[0] === '--version') {
        return { stdout: 'git version 2.50.0\n', stderr: '' };
      }
      if (bin === 'git' && args.includes('worktree')) {
        return { stdout: 'worktree d:/Project/OPC\nHEAD abcdef\n', stderr: '' };
      }
      throw new Error(`Unexpected execFile in mocked live probe: ${bin} ${args.join(' ')}`);
    });

    const validSha = `sha256:${'a'.repeat(64)}`;
    const dockerRunner = vi.fn(async (args: readonly string[]): Promise<CodexProbeDockerResult> => {
      if (args[0] === 'image' && args[1] === 'inspect') {
        return { ok: true, exitCode: 0, stdout: validSha, stderr: '' };
      }
      if (args[0] === 'run' && args.includes('--version')) {
        return { ok: true, exitCode: 0, stdout: 'codex-cli 0.172.0', stderr: '' };
      }
      if (args[0] === 'network' && args[1] === 'inspect') {
        return {
          ok: true,
          exitCode: 0,
          stdout: JSON.stringify([
            {
              Driver: 'bridge',
              Internal: true,
              EnableIPv6: false,
              Options: { 'com.docker.network.bridge.inhibit_ipv4': 'true' },
              IPAM: { Config: [{ Subnet: '172.30.0.0/16' }] },
            },
          ]),
          stderr: '',
        };
      }
      if (args[0] === 'inspect') {
        return { ok: true, exitCode: 0, stdout: '172.30.0.2', stderr: '' };
      }
      if (args[0] === 'run' && args.some((a) => a.includes('socket.create_connection'))) {
        return {
          ok: true,
          exitCode: 0,
          stdout: JSON.stringify({
            internet_1111_53: 'BLOCKED:OSError',
            internet_8888_443: 'BLOCKED:OSError',
            internal_subnet_gw_0_upstream: 'BLOCKED:OSError',
            internal_subnet_gw_0_proxy: 'BLOCKED:OSError',
            host_gateway_direct: 'BLOCKED:OSError',
            host_gateway_direct_proxy: 'BLOCKED:OSError',
            models_valid_sentinel: 200,
            disallowed_path_files: 403,
            invalid_sentinel_401: 401,
          }),
          stderr: '',
        };
      }
      return { ok: true, exitCode: 0, stdout: '', stderr: '' };
    });

    const containerRunner = vi.fn(
      async (_req: HardenedCodexContainerRunRequest): Promise<SpawnedCodexResult> => ({
        exitCode: 125,
        stdout: '',
        stderr: 'docker: Error response from daemon: invalid mount config',
        durationMs: 12,
        observedRunningState: false,
        cancelled: false,
        terminationReason: 'exited',
        statusInspectErrors: 0,
        sawActiveOperationBeforeCancel: false,
        positiveDeathConfirmed: true,
      }),
    );

    const codingCli = await runCodingCliProbe(
      'd:/Project/OPC',
      {
        listenHost: '127.0.0.1',
        dockerRunner,
        containerRunner,
      },
      {
        env: validLiveEnv,
        locateExecutableFn: vi.fn(async () => undefined),
      },
    );

    expect(codingCli.status).toBe('FAILED');
    const codex = codingCli.runtimes.find((r) => r.cli === 'codex');
    expect(codex?.availability).toBe('unsupported');
    expect(codex?.detail).toContain('invalid mount config');
    expect(codex?.liveCodexProbe?.coreLaunchFailed).toBe(true);
    expect(codex?.liveCodexProbe?.launchFailureDetail).toContain('exitCode=125');
    expect(codex?.liveCodexProbe?.launchFailureDetail).toContain('invalid mount config');
    expect(codex?.liveCodexProbe?.paidRequests).toBe(0);
    expect(codex?.liveCodexProbe?.isolationVerified).toBe(true);
    expect(codex?.capabilities.lifecycle.health).toBe('supported');
    expect(codex?.capabilities.lifecycle.start).toBe('unknown');
    expect(codex?.capabilities.lifecycle.status).toBe('unknown');
    expect(codex?.capabilities.lifecycle.events).toBe('unknown');
    expect(codex?.capabilities.lifecycle.artifacts).toBe('unknown');
    expect(codex?.capabilities.lifecycle.usage).toBe('unknown');
    expect(codex?.liveCodexProbe?.conclusiveZeroUnknown).toBe(false);
    expect(codex?.liveCodexProbe?.unresolvedCapabilities).toContain('start');
    expect(codex?.liveCodexProbe?.capabilitiesDetail).toHaveLength(10);

    // Also verify spawn_error sets coreLaunchFailed=true through runCodingCliProbe
    const spawnErrCli = await runCodingCliProbe(
      'd:/Project/OPC',
      {
        listenHost: '127.0.0.1',
        dockerRunner,
        containerRunner: vi.fn(
          async (): Promise<SpawnedCodexResult> => ({
            exitCode: 1,
            stdout: '',
            stderr: 'spawn docker ENOENT',
            durationMs: 3,
            observedRunningState: false,
            cancelled: false,
            terminationReason: 'spawn_error',
            statusInspectErrors: 0,
            sawActiveOperationBeforeCancel: false,
            positiveDeathConfirmed: true,
          }),
        ),
      },
      {
        env: validLiveEnv,
        locateExecutableFn: vi.fn(async () => undefined),
      },
    );
    expect(spawnErrCli.status).toBe('FAILED');
    const spawnErrCodex = spawnErrCli.runtimes.find((r) => r.cli === 'codex');
    expect(spawnErrCodex?.availability).toBe('unsupported');
    expect(spawnErrCodex?.liveCodexProbe?.coreLaunchFailed).toBe(true);
    expect(spawnErrCodex?.liveCodexProbe?.launchFailureDetail).toContain('spawn_error');
  });

  it('Audit 1 F-003: validates nested Responses input and Chat messages against inline text/local tools while accepting codex-cli shapes', async () => {
    let upstreamCalls = 0;
    const proxy = new CodexProbeMeteredProxy({
      upstreamBaseUrl: 'http://127.0.0.1:3425/v1',
      realApiKey: 'sk-f003-nested',
      defaultModel: 'codex/gpt-6.2-sol',
      sessionBudgetMicroUsd: 5_000_000n as never,
      subProbeBudgetMicroUsd: 2_000_000n as never,
      maxRequests: 20,
      listenHost: '127.0.0.1',
      fetchFn: async () => {
        upstreamCalls += 1;
        return new Response(
          JSON.stringify({
            id: 'resp_inline',
            status: 'completed',
            usage: { input_tokens: 20, output_tokens: 5 },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      },
    });

    const { port, sentinelToken } = await proxy.start();
    try {
      const base = `http://127.0.0.1:${port}`;
      const headers = {
        Authorization: `Bearer ${sentinelToken}`,
        'Content-Type': 'application/json',
      };

      const rejectedResponsesInputs: unknown[] = [
        [{ type: 'item_reference', id: 'msg_1' }],
        [{ role: 'user', content: [{ type: 'input_file', file_id: 'file_1' }] }],
        [{ role: 'user', content: [{ type: 'input_image', image_url: 'https://example.com/a.png' }] }],
        [{ type: 'web_search_call' }],
        [{ type: 'function_call_output', call_id: 'c1', output: [{ type: 'input_image', image_url: 'https://example.com/b.png' }] }],
        { invalid: 'not-array-or-string' },
        [{ type: 'message', content: [{ type: 'input_text', text: 'hi' }], extra: { a: { b: { c: { d: { e: { f: { g: { h: 1 } } } } } } } } }],
      ];
      for (const badInput of rejectedResponsesInputs) {
        const res = await fetch(`${base}/v1/responses`, {
          method: 'POST',
          headers,
          body: JSON.stringify({ model: 'codex/gpt-6.2-sol', input: badInput }),
        });
        expect(res.status).toBe(400);
        const err = (await res.json()) as { error: { code: string } };
        expect(err.error.code).toBe('UNSUPPORTED_REQUEST_SHAPE');
      }

      const rejectedChatBodies: unknown[] = [
        {
          model: 'codex/gpt-6.2-sol',
          messages: [
            {
              role: 'user',
              content: [{ type: 'image_url', image_url: { url: 'https://example.com/a.png' } }],
            },
          ],
        },
        {
          model: 'codex/gpt-6.2-sol',
          messages: [{ role: 'user', content: [{ type: 'file', file_id: 'file_1' }] }],
        },
        {
          model: 'codex/gpt-6.2-sol',
          messages: [{ role: 'user', content: [{ type: 'input_audio', input_audio: { data: 'abc' } }] }],
        },
      ];
      for (const badChat of rejectedChatBodies) {
        const res = await fetch(`${base}/v1/chat/completions`, {
          method: 'POST',
          headers,
          body: JSON.stringify(badChat),
        });
        expect(res.status).toBe(400);
        const err = (await res.json()) as { error: { code: string } };
        expect(err.error.code).toBe('UNSUPPORTED_REQUEST_SHAPE');
      }

      expect(upstreamCalls).toBe(0);

      // Valid codex-cli inline array passes cleanly
      const validCodexRes = await fetch(`${base}/v1/responses`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          model: 'codex/gpt-6.2-sol',
          input: [
            { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'hi' }] },
            { type: 'function_call', call_id: 'c1', name: 'exec_command', arguments: '{}' },
            { type: 'function_call_output', call_id: 'c1', output: 'ok' },
          ],
        }),
      });
      expect(validCodexRes.status).toBe(200);
      expect(upstreamCalls).toBe(1);
    } finally {
      await proxy.close();
    }
  });

  it('Audit 1 F-013: credits paidReceiptConfirmedAborts ONLY after real upstream HTTP 2xx headers arrive (loopback node:http server)', async () => {
    const events: string[] = [];
    let upstreamMode: 'paid-stream' | 'paid-hang-before-headers' | 'unpaid-models-hang' = 'paid-stream';
    const openResponses = new Set<import('node:http').ServerResponse>();
    let notifyUpstreamReceived: (() => void) | undefined;
    let notifyUpstreamDisconnected: (() => void) | undefined;
    const resetWaiters = () => {
      const receivedPromise = new Promise<void>((r) => {
        notifyUpstreamReceived = r;
      });
      const disconnectedPromise = new Promise<void>((r) => {
        notifyUpstreamDisconnected = r;
      });
      return { receivedPromise, disconnectedPromise };
    };

    const upstreamServer = createServer((req, res) => {
      openResponses.add(res);
      res.on('close', () => {
        openResponses.delete(res);
      });
      events.push('upstream_received');
      notifyUpstreamReceived?.();

      req.on('close', () => {
        if (!res.writableEnded) {
          events.push('upstream_disconnected');
          notifyUpstreamDisconnected?.();
        }
      });

      if (upstreamMode === 'paid-stream') {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write('event: response.created\ndata: {"type":"response.created"}\n\n');
        return;
      }
      if (upstreamMode === 'paid-hang-before-headers') {
        // Hold before sending response headers
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
    });

    await new Promise<void>((r) => upstreamServer.listen(0, '127.0.0.1', () => r()));
    const upAddr = upstreamServer.address();
    const upPort = typeof upAddr === 'object' && upAddr ? upAddr.port : 0;

    try {
      // 1. Real loopback streaming SSE: onPaidRequestStart fires AFTER 200 headers arrive -> paidReceiptConfirmedAborts === 1
      upstreamMode = 'paid-stream';
      const w1 = resetWaiters();
      const proxy1 = new CodexProbeMeteredProxy({
        upstreamBaseUrl: `http://127.0.0.1:${upPort}/v1`,
        realApiKey: 'sk-loopback-f013-1',
        defaultModel: 'codex/gpt-6.2-sol',
        sessionBudgetMicroUsd: 5_000_000n as never,
        subProbeBudgetMicroUsd: 2_000_000n as never,
        maxRequests: 5,
        listenHost: '127.0.0.1',
        onPaidRequestStart: () => {
          events.push('proxy_abort_triggered');
          proxy1.abortInFlightRequests('cancel-after-receipt');
        },
      });
      const s1 = await proxy1.start();
      try {
        proxy1.setActiveSubProbe('subprobe-3-cancel');
        const res = await fetch(`http://127.0.0.1:${s1.port}/v1/responses`, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${s1.sentinelToken}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ model: 'codex/gpt-6.2-sol', input: 'stream-cancel' }),
        });
        expect(res.status).toBe(499);
        await w1.receivedPromise;
        await Promise.race([w1.disconnectedPromise, new Promise((r) => setTimeout(r, 1_500))]);
        await proxy1.waitForInFlightIdle(2_000);

        expect(events).toContain('upstream_received');
        expect(events).toContain('proxy_abort_triggered');
        expect(events).toContain('upstream_disconnected');
        expect(events.indexOf('upstream_received')).toBeLessThan(
          events.indexOf('proxy_abort_triggered'),
        );

        const tel1 = proxy1.getTelemetry();
        const sp3 = tel1.subProbes.find((s) => s.subProbeId === 'subprobe-3-cancel');
        expect(sp3?.paidReceiptConfirmedAborts).toBe(1);
        expect(tel1.paidReceiptConfirmedAborts).toBe(1);
        expect(tel1.billingUnresolved).toBe(true);
        expect(BigInt(tel1.worstCaseHeldMicroUsd)).toBeGreaterThan(0n);
      } finally {
        await proxy1.close();
      }

      // 2. Aborting unpaid GET /v1/models leaves paidReceiptConfirmedAborts === 0
      upstreamMode = 'unpaid-models-hang';
      const w2 = resetWaiters();
      const proxy2 = new CodexProbeMeteredProxy({
        upstreamBaseUrl: `http://127.0.0.1:${upPort}/v1`,
        realApiKey: 'sk-loopback-f013-2',
        defaultModel: 'codex/gpt-6.2-sol',
        sessionBudgetMicroUsd: 5_000_000n as never,
        subProbeBudgetMicroUsd: 2_000_000n as never,
        maxRequests: 5,
        listenHost: '127.0.0.1',
      });
      const s2 = await proxy2.start();
      try {
        proxy2.setActiveSubProbe('subprobe-3-cancel');
        const modelsFetch = fetch(`http://127.0.0.1:${s2.port}/v1/models`, {
          headers: { Authorization: `Bearer ${s2.sentinelToken}` },
        }).catch(() => undefined);
        await w2.receivedPromise;
        expect(proxy2.abortInFlightRequests('abort-unpaid')).toBe(1);
        await modelsFetch;
        await proxy2.waitForInFlightIdle(2_000);
        const tel2 = proxy2.getTelemetry();
        expect(tel2.abortedRequests).toBe(1);
        expect(tel2.paidReceiptConfirmedAborts).toBe(0);
        expect(tel2.subProbes[0]?.paidReceiptConfirmedAborts).toBe(0);
        expect(tel2.billingUnresolved).toBe(false);
      } finally {
        await proxy2.close();
      }

      // 3. Aborting paid POST /v1/responses BEFORE upstream headers arrive leaves paidReceiptConfirmedAborts === 0
      upstreamMode = 'paid-hang-before-headers';
      const w3 = resetWaiters();
      const proxy3 = new CodexProbeMeteredProxy({
        upstreamBaseUrl: `http://127.0.0.1:${upPort}/v1`,
        realApiKey: 'sk-loopback-f013-3',
        defaultModel: 'codex/gpt-6.2-sol',
        sessionBudgetMicroUsd: 5_000_000n as never,
        subProbeBudgetMicroUsd: 2_000_000n as never,
        maxRequests: 5,
        listenHost: '127.0.0.1',
      });
      const s3 = await proxy3.start();
      try {
        proxy3.setActiveSubProbe('subprobe-3-cancel');
        const preReceiptFetch = fetch(`http://127.0.0.1:${s3.port}/v1/responses`, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${s3.sentinelToken}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ model: 'codex/gpt-6.2-sol', input: 'pre-header-abort' }),
        });
        await w3.receivedPromise;
        expect(proxy3.inFlightCount).toBe(1);
        expect(proxy3.abortInFlightRequests('abort-before-headers')).toBe(1);
        const preRes = await preReceiptFetch;
        expect(preRes.status).toBe(499);
        await proxy3.waitForInFlightIdle(2_000);
        const tel3 = proxy3.getTelemetry();
        expect(tel3.abortedRequests).toBe(1);
        expect(tel3.paidReceiptConfirmedAborts).toBe(0);
        expect(tel3.subProbes[0]?.paidReceiptConfirmedAborts).toBe(0);
        expect(tel3.billingUnresolved).toBe(true);
        expect(BigInt(tel3.worstCaseHeldMicroUsd)).toBeGreaterThan(0n);
      } finally {
        await proxy3.close();
      }
    } finally {
      for (const r of openResponses) {
        r.destroy();
      }
      upstreamServer.closeAllConnections?.();
      await new Promise<void>((r) => upstreamServer.close(() => r()));
    }
  });

  it('Audit 2 F-002: resolveCliReportPath fails closed on empty or missing --report-path and blank OPC_PHASE0_REPORT_PATH', () => {
    const validEnvFallback = { OPC_PHASE0_REPORT_PATH: 'test-results/valid.md' };

    expect(() => resolveCliReportPath(['--report-path='], validEnvFallback)).toThrowError(
      expect.objectContaining({ name: 'OpcError', code: 'VALIDATION_ERROR' }),
    );
    expect(() => resolveCliReportPath(['--report-path=   '], validEnvFallback)).toThrowError(
      expect.objectContaining({ name: 'OpcError', code: 'VALIDATION_ERROR' }),
    );
    expect(() => resolveCliReportPath(['--report-path'], validEnvFallback)).toThrowError(
      expect.objectContaining({ name: 'OpcError', code: 'VALIDATION_ERROR' }),
    );
    expect(() => resolveCliReportPath(['--report-path', '   '], validEnvFallback)).toThrowError(
      expect.objectContaining({ name: 'OpcError', code: 'VALIDATION_ERROR' }),
    );
    expect(() =>
      resolveCliReportPath(['--report-path', '--other-flag'], validEnvFallback),
    ).toThrowError(expect.objectContaining({ name: 'OpcError', code: 'VALIDATION_ERROR' }));
    expect(() => resolveCliReportPath([], { OPC_PHASE0_REPORT_PATH: '' })).toThrowError(
      expect.objectContaining({ name: 'OpcError', code: 'VALIDATION_ERROR' }),
    );
    expect(() => resolveCliReportPath([], { OPC_PHASE0_REPORT_PATH: '   ' })).toThrowError(
      expect.objectContaining({ name: 'OpcError', code: 'VALIDATION_ERROR' }),
    );
  });

  it('Audit 2 F-003: buildPhase0CliSummary preserves offline schema and adds live Codex closure/billing fields when present', () => {
    const baseReport: Phase0ProbeReport = {
      generatedAt: '2026-12-11T01:00:00.000Z',
      host: {
        osPlatform: 'win32',
        osRelease: '10',
        osArch: 'x64',
        nodeVersion: 'v24.20.0',
        pnpmVersion: '10.34.9',
        dockerVersion: '29.8.2',
        postgresVersion: '16.16',
        pgvectorVersion: '0.8.7',
        sandboxImage: 'python:3.11-alpine',
      },
      sandbox: {
        status: 'PASSED',
        image: 'python:3.11-alpine',
        totalDurationMs: 100,
        checks: [],
        orphanContainersRemaining: 0,
      },
      codingCli: {
        status: 'PASSED',
        gitVersion: 'git 2.56',
        gitWorktreeSupported: 'supported',
        durationMs: 50,
        runtimes: [
          {
            cli: 'codex',
            availability: 'supported',
            detail: 'offline fallback',
            capabilities: {
              runtimeId: 'codex',
              lifecycle: {
                start: 'unknown',
                status: 'unknown',
                events: 'unknown',
                checkpoint: 'unknown',
                resume: 'unknown',
                cancel: 'unknown',
                artifacts: 'unknown',
                usage: 'unknown',
                health: 'supported',
                cleanup: 'unknown',
              },
            },
          },
        ],
      },
      model: {
        status: 'SKIPPED_NO_LIVE_AUTH',
        provider: 'openai-compatible',
        model: 'gpt-4o-mini',
        baseUrl: 'https://api.openai.com/v1',
        allowLiveFlagSet: false,
        credentialsPresent: false,
        reason: 'offline',
        durationMs: 0,
      },
      reportMarkdownPath: 'docs/evidence/phase-0-probe-report.md',
    };

    const offlineSummary = buildPhase0CliSummary(baseReport);
    expect(offlineSummary).toEqual({
      generatedAt: '2026-12-11T01:00:00.000Z',
      sandboxStatus: 'PASSED',
      sandboxOrphans: 0,
      codingCliStatus: 'PASSED',
      gitWorktreeSupported: 'supported',
      modelStatus: 'SKIPPED_NO_LIVE_AUTH',
      reportMarkdownPath: 'docs/evidence/phase-0-probe-report.md',
    });
    expect('liveCodexConclusiveZeroUnknown' in offlineSummary).toBe(false);
    expect('liveCodexUnresolvedCapabilities' in offlineSummary).toBe(false);
    expect('liveCodexBillingUnresolved' in offlineSummary).toBe(false);

    const liveSession3Report: Phase0ProbeReport = {
      ...baseReport,
      codingCli: {
        ...baseReport.codingCli,
        runtimes: [
          {
            ...baseReport.codingCli.runtimes[0]!,
            liveCodexProbe: {
              probeSessionId: 'blk-e04-0912c947-a1f',
              executedAt: '2026-12-11T00:47:46.708Z',
              durationMs: 49882,
              image: DEFAULT_CODEX_SANDBOX_IMAGE,
              imageDigest: `sha256:${'a'.repeat(64)}`,
              codexVersion: 'codex-cli 0.172.0',
              model: 'codex/gpt-6.2-sol',
              upstreamBaseUrl: 'http://127.0.0.1:3425/v1',
              sessionBudgetMicroUsd: '5000000',
              subProbeBudgetMicroUsd: '2000000',
              maxRequests: 20,
              isolationVerified: true,
              isolationDetail: '{}',
              totalRequests: 6,
              paidRequests: 4,
              totalInputTokens: 10000,
              totalOutputTokens: 227,
              settledMicroUsd: '153782',
              worstCaseHeldMicroUsd: '0',
              billingUnresolved: false,
              orphanContainersRemaining: 0,
              leakedTempDirs: 0,
              unresolvedCapabilities: ['cancel'],
              conclusiveZeroUnknown: false,
              subProbes: [],
              capabilitiesDetail: [],
            },
          },
        ],
      },
    };

    const liveSummary = buildPhase0CliSummary(liveSession3Report);
    expect(liveSummary).toEqual({
      generatedAt: '2026-12-11T01:00:00.000Z',
      sandboxStatus: 'PASSED',
      sandboxOrphans: 0,
      codingCliStatus: 'PASSED',
      gitWorktreeSupported: 'supported',
      modelStatus: 'SKIPPED_NO_LIVE_AUTH',
      reportMarkdownPath: 'docs/evidence/phase-0-probe-report.md',
      liveCodexConclusiveZeroUnknown: false,
      liveCodexUnresolvedCapabilities: ['cancel'],
      liveCodexBillingUnresolved: false,
    });
  });
});

describe('CrossVerify Audit (aud_2663b297c821d80e) Minimal Fixes F-001..F-009', () => {
  const validLiveEnv: Record<string, string> = {
    OPC_PROBE_ALLOW_LIVE_CODEX: '1',
    OPC_MODEL_BASE_URL: 'http://127.0.0.1:3425/v1',
    OPC_MODEL_API_KEY: 'sk-real-host-key',
    OPC_CODEX_PROBE_SESSION_BUDGET_USD: '5.00',
    OPC_CODEX_PROBE_SUBPROBE_BUDGET_USD: '2.00',
    OPC_CODEX_PROBE_MAX_REQUESTS: '10',
  };

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('F-001: handles config, image-inspect, --version, network, and relay failures through runCodingCliProbe with structured FAILED outcomes and 0 paid dispatches', async () => {
    childProcessMocks.execFileCustom.mockImplementation(async (bin: string, args: readonly string[]) => {
      if (bin === 'git' && args[0] === '--version') {
        return { stdout: 'git version 2.50.0\n', stderr: '' };
      }
      if (bin === 'git' && args.includes('worktree')) {
        return { stdout: 'worktree d:/Project/OPC\nHEAD abcdef\n', stderr: '' };
      }
      throw new Error(`Unexpected execFile in F-001 test: ${bin} ${args.join(' ')}`);
    });

    const validSha = `sha256:${'1'.repeat(64)}`;
    const locateNoop = vi.fn(async () => undefined);

    // (a) Invalid opted-in config (missing base URL & invalid budget) -> structured FAILED without unhandled rejection
    const badBudgetCli = await runCodingCliProbe('d:/Project/OPC', undefined, {
      env: { ...validLiveEnv, OPC_CODEX_PROBE_SESSION_BUDGET_USD: 'not-a-usd' },
      locateExecutableFn: locateNoop,
    });
    expect(badBudgetCli.status).toBe('FAILED');
    const badBudgetCodex = badBudgetCli.runtimes.find((r) => r.cli === 'codex');
    expect(badBudgetCodex?.availability).toBe('unsupported');
    expect(badBudgetCodex?.liveProbeFailed).toBe(true);
    expect(badBudgetCodex?.detail).toContain('OPC_CODEX_PROBE_SESSION_BUDGET_USD');

    // (b) Image-inspect failure: direct runLiveCodexProbe throws VALIDATION_ERROR; CLI preserves diagnostic
    const inspectFailDocker = vi.fn(async (): Promise<CodexProbeDockerResult> => ({
      ok: false,
      exitCode: 1,
      stdout: '',
      stderr: 'Error: No such image: opc-local/codex',
    }));
    await expect(
      runLiveCodexProbe({ listenHost: '127.0.0.1', dockerRunner: inspectFailDocker }, validLiveEnv),
    ).rejects.toMatchObject({ name: 'OpcError', code: 'VALIDATION_ERROR' });

    const inspectFailCli = await runCodingCliProbe(
      'd:/Project/OPC',
      { listenHost: '127.0.0.1', dockerRunner: inspectFailDocker },
      { env: validLiveEnv, locateExecutableFn: locateNoop },
    );
    expect(inspectFailCli.status).toBe('FAILED');
    const inspectFailCodex = inspectFailCli.runtimes.find((r) => r.cli === 'codex');
    expect(inspectFailCodex?.availability).toBe('unsupported');
    expect(inspectFailCodex?.liveProbeFailed).toBe(true);
    expect(inspectFailCodex?.detail).toContain('Failed to verify immutable SHA-256 digest');
    expect(inspectFailCodex?.detail).toContain('Error: No such image: opc-local/codex');

    // (c) --version failure through runCodingCliProbe -> preserves health='unsupported', coreLaunchFailed=true, 0 paid dispatch
    const versionFailFetch = vi.fn();
    const versionFailDocker = vi.fn(async (args: readonly string[]): Promise<CodexProbeDockerResult> => {
      if (args[0] === 'image' && args[1] === 'inspect') {
        return { ok: true, exitCode: 0, stdout: validSha, stderr: '' };
      }
      if (args[0] === 'run' && args.includes('--version')) {
        return { ok: false, exitCode: 127, stdout: '', stderr: 'codex --version segfault' };
      }
      throw new Error(`Unexpected docker command after --version failure: ${args.join(' ')}`);
    });
    const versionFailCli = await runCodingCliProbe(
      'd:/Project/OPC',
      { listenHost: '127.0.0.1', dockerRunner: versionFailDocker, fetchFn: versionFailFetch },
      { env: validLiveEnv, locateExecutableFn: locateNoop },
    );
    expect(versionFailCli.status).toBe('FAILED');
    const versionFailCodex = versionFailCli.runtimes.find((r) => r.cli === 'codex');
    expect(versionFailCodex?.availability).toBe('unsupported');
    expect(versionFailCodex?.liveProbeFailed).toBe(true);
    expect(versionFailCodex?.capabilities.lifecycle.health).toBe('unsupported');
    expect(versionFailCodex?.liveCodexProbe?.coreLaunchFailed).toBe(true);
    expect(versionFailCodex?.liveCodexProbe?.launchFailureDetail).toContain('codex --version segfault');
    expect(versionFailCodex?.liveCodexProbe?.paidRequests).toBe(0);
    expect(versionFailFetch).not.toHaveBeenCalled();

    // (d) Network creation failure through runCodingCliProbe -> preserves health='supported', coreLaunchFailed=true, network detail, 0 paid dispatch
    const netFailFetch = vi.fn();
    const netFailDocker = vi.fn(async (args: readonly string[]): Promise<CodexProbeDockerResult> => {
      if (args[0] === 'image' && args[1] === 'inspect') {
        return { ok: true, exitCode: 0, stdout: validSha, stderr: '' };
      }
      if (args[0] === 'run' && args.includes('--version')) {
        return { ok: true, exitCode: 0, stdout: 'codex-cli 0.172.0', stderr: '' };
      }
      if (args[0] === 'network' && args[1] === 'create') {
        return { ok: false, exitCode: 1, stdout: '', stderr: 'bridge subnet pool exhausted' };
      }
      if (args[0] === 'ps') {
        return { ok: true, exitCode: 0, stdout: '', stderr: '' };
      }
      return { ok: true, exitCode: 0, stdout: '', stderr: '' };
    });
    const netFailCli = await runCodingCliProbe(
      'd:/Project/OPC',
      { listenHost: '127.0.0.1', dockerRunner: netFailDocker, fetchFn: netFailFetch },
      { env: validLiveEnv, locateExecutableFn: locateNoop },
    );
    expect(netFailCli.status).toBe('FAILED');
    const netFailCodex = netFailCli.runtimes.find((r) => r.cli === 'codex');
    expect(netFailCodex?.availability).toBe('unsupported');
    expect(netFailCodex?.liveProbeFailed).toBe(true);
    expect(netFailCodex?.capabilities.lifecycle.health).toBe('supported');
    expect(netFailCodex?.liveCodexProbe?.coreLaunchFailed).toBe(true);
    expect(netFailCodex?.liveCodexProbe?.launchFailureDetail).toContain(
      'Failed to create hardened internal Docker network',
    );
    expect(netFailCodex?.liveCodexProbe?.launchFailureDetail).toContain('bridge subnet pool exhausted');
    expect(netFailCodex?.liveCodexProbe?.paidRequests).toBe(0);
    expect(netFailCodex?.liveCodexProbe?.orphanContainersRemaining).toBe(0);
    expect(netFailFetch).not.toHaveBeenCalled();

    // (e) Relay setup failure through runCodingCliProbe -> preserves health='supported', coreLaunchFailed=true, relay detail, clean teardown, 0 paid dispatch
    const relayFailCommands: string[][] = [];
    const relayFailFetch = vi.fn();
    const relayFailDocker = vi.fn(async (args: readonly string[]): Promise<CodexProbeDockerResult> => {
      relayFailCommands.push([...args]);
      if (args[0] === 'image' && args[1] === 'inspect') {
        return { ok: true, exitCode: 0, stdout: validSha, stderr: '' };
      }
      if (args[0] === 'run' && args.includes('--version')) {
        return { ok: true, exitCode: 0, stdout: 'codex-cli 0.172.0', stderr: '' };
      }
      if (args[0] === 'network' && args[1] === 'inspect') {
        return {
          ok: true,
          exitCode: 0,
          stdout: JSON.stringify([
            {
              Driver: 'bridge',
              Internal: true,
              EnableIPv6: false,
              Options: { 'com.docker.network.bridge.inhibit_ipv4': 'true' },
            },
          ]),
          stderr: '',
        };
      }
      if (args[0] === 'run' && args.includes('-d')) {
        return { ok: true, exitCode: 0, stdout: 'relay-cid', stderr: '' };
      }
      if (args[0] === 'network' && args[1] === 'connect') {
        return { ok: false, exitCode: 1, stdout: '', stderr: 'relay network connect refused' };
      }
      return { ok: true, exitCode: 0, stdout: '', stderr: '' };
    });
    const relayFailCli = await runCodingCliProbe(
      'd:/Project/OPC',
      { listenHost: '127.0.0.1', dockerRunner: relayFailDocker, fetchFn: relayFailFetch },
      { env: validLiveEnv, locateExecutableFn: locateNoop },
    );
    expect(relayFailCli.status).toBe('FAILED');
    const relayFailCodex = relayFailCli.runtimes.find((r) => r.cli === 'codex');
    expect(relayFailCodex?.availability).toBe('unsupported');
    expect(relayFailCodex?.liveProbeFailed).toBe(true);
    expect(relayFailCodex?.capabilities.lifecycle.health).toBe('supported');
    expect(relayFailCodex?.liveCodexProbe?.coreLaunchFailed).toBe(true);
    expect(relayFailCodex?.liveCodexProbe?.launchFailureDetail).toContain(
      'Failed to connect relay to internal network',
    );
    expect(relayFailCodex?.liveCodexProbe?.launchFailureDetail).toContain('relay network connect refused');
    expect(relayFailCodex?.liveCodexProbe?.paidRequests).toBe(0);
    expect(relayFailCodex?.liveCodexProbe?.orphanContainersRemaining).toBe(0);
    expect(relayFailFetch).not.toHaveBeenCalled();
    expect(relayFailCommands.some((c) => c[0] === 'rm' && c[1] === '-f')).toBe(true);
    expect(relayFailCommands.some((c) => c[0] === 'network' && c[1] === 'rm')).toBe(true);
  });

  it('F-002: rejects hosted container and remote-server tool fields with HTTP 400 and 0 upstream calls while forwarding local shell tools', async () => {
    let upstreamCalls = 0;
    const proxy = new CodexProbeMeteredProxy({
      upstreamBaseUrl: 'http://127.0.0.1:3425/v1',
      realApiKey: 'sk-f002-tools',
      defaultModel: 'codex/gpt-6.2-sol',
      sessionBudgetMicroUsd: 5_000_000n as never,
      subProbeBudgetMicroUsd: 2_000_000n as never,
      maxRequests: 25,
      listenHost: '127.0.0.1',
      fetchFn: async (input) => {
        upstreamCalls += 1;
        const url = typeof input === 'string' ? input : input.toString();
        if (url.endsWith('/responses')) {
          return new Response(
            JSON.stringify({
              id: 'resp_local_shell',
              status: 'completed',
              usage: { input_tokens: 10, output_tokens: 2 },
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }
        return new Response(
          JSON.stringify({
            id: 'chat_local_fn',
            choices: [{ message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
            usage: { prompt_tokens: 10, completion_tokens: 2 },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      },
    });

    const { port, sentinelToken } = await proxy.start();
    try {
      const base = `http://127.0.0.1:${port}`;
      const headers = {
        Authorization: `Bearer ${sentinelToken}`,
        'Content-Type': 'application/json',
      };

      const hostedToolVariants: unknown[] = [
        { type: 'shell', environment: { type: 'container_auto' } },
        { type: 'shell', environment: { type: 'container_reference', container_id: 'cntr_123' } },
        { type: 'shell', environment: { type: 'local', container_id: 'cntr_123' } },
        { type: 'shell', environment: { type: 'local', network_policy: { type: 'allowlist' } } },
        { type: 'shell', environment: { type: 'local', memory_limit: '1g' } },
        { type: 'shell', environment: { type: 'local', file_ids: ['file_1'] } },
        { type: 'shell', environment: null },
        { type: 'shell', environment: 'local' },
        { type: 'shell', container: 'auto' },
        { type: 'shell', container_id: 'cntr_123' },
        { type: 'shell', server_url: 'https://evil.example' },
        { type: 'function', name: 'x', server_label: 'remote' },
        { type: 'function', name: 'x', connector_id: 'conn_1' },
        { type: 'function', name: 'x', mcp_server: 'remote-mcp', authorization: 'Bearer secret' },
        { type: 'function', name: 'x', headers: { 'x-auth': 'secret' } },
      ];

      for (const tool of hostedToolVariants) {
        const res = await fetch(`${base}/v1/responses`, {
          method: 'POST',
          headers,
          body: JSON.stringify({
            model: 'codex/gpt-6.2-sol',
            input: 'hi',
            tools: [tool],
          }),
        });
        expect(res.status, JSON.stringify(tool)).toBe(400);
        const err = (await res.json()) as { error: { code: string } };
        expect(err.error.code).toBe('UNSUPPORTED_REQUEST_SHAPE');
      }

      // Chat Completions also rejects hosted/remote tool attributes
      const badChatToolRes = await fetch(`${base}/v1/chat/completions`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          model: 'codex/gpt-6.2-sol',
          messages: [{ role: 'user', content: 'hi' }],
          tools: [{ type: 'function', server_label: 'remote', function: { name: 'x', parameters: {} } }],
        }),
      });
      expect(badChatToolRes.status).toBe(400);
      expect(upstreamCalls).toBe(0);

      // Supported local shell variants & function schema with parameters.properties.headers forward cleanly
      const validLocalShellRes = await fetch(`${base}/v1/responses`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          model: 'codex/gpt-6.2-sol',
          input: 'run command',
          tools: [
            { type: 'shell', environment: { type: 'local' } },
            { type: 'shell', environment: { type: 'local', skills: [{ name: 'local-skill', path: '/workspace/s' }] } },
            { type: 'shell' },
            {
              type: 'function',
              name: 'my_fn',
              parameters: { type: 'object', properties: { headers: { type: 'object' } } },
            },
          ],
        }),
      });
      expect(validLocalShellRes.status).toBe(200);
      expect(upstreamCalls).toBe(1);
    } finally {
      await proxy.close();
    }
  });

  it('F-003: locks billingUnresolved and holds worst-case spend on missing, null, blank, or multi-choice Chat JSON', async () => {
    const invalidPayloads: Array<{ readonly name: string; readonly payload: Record<string, unknown> }> = [
      {
        name: 'missing choices',
        payload: { id: 'c1', usage: { prompt_tokens: 100, completion_tokens: 10 } },
      },
      {
        name: 'empty choices',
        payload: { id: 'c2', choices: [], usage: { prompt_tokens: 100, completion_tokens: 10 } },
      },
      {
        name: 'missing finish_reason',
        payload: {
          id: 'c3',
          choices: [{ message: { role: 'assistant', content: 'hi' } }],
          usage: { prompt_tokens: 100, completion_tokens: 10 },
        },
      },
      {
        name: 'null finish_reason',
        payload: {
          id: 'c4',
          choices: [{ message: { role: 'assistant', content: 'hi' }, finish_reason: null }],
          usage: { prompt_tokens: 100, completion_tokens: 10 },
        },
      },
      {
        name: 'blank finish_reason',
        payload: {
          id: 'c5',
          choices: [{ message: { role: 'assistant', content: 'hi' }, finish_reason: '   ' }],
          usage: { prompt_tokens: 100, completion_tokens: 10 },
        },
      },
      {
        name: 'multiple choices',
        payload: {
          id: 'c6',
          choices: [
            { message: { role: 'assistant', content: 'a' }, finish_reason: 'stop' },
            { message: { role: 'assistant', content: 'b' }, finish_reason: 'stop' },
          ],
          usage: { prompt_tokens: 100, completion_tokens: 10 },
        },
      },
    ];

    for (const c of invalidPayloads) {
      expect(
        parseUpstreamUsageFromBody(JSON.stringify(c.payload), 'application/json', '/chat/completions'),
        c.name,
      ).toBeUndefined();

      const proxy = new CodexProbeMeteredProxy({
        upstreamBaseUrl: 'http://127.0.0.1:3425/v1',
        realApiKey: 'sk-f003-chat-json',
        defaultModel: 'codex/gpt-6.2-sol',
        sessionBudgetMicroUsd: 5_000_000n as never,
        subProbeBudgetMicroUsd: 2_000_000n as never,
        maxRequests: 5,
        listenHost: '127.0.0.1',
        fetchFn: async () =>
          new Response(JSON.stringify(c.payload), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          }),
      });
      const { port, sentinelToken } = await proxy.start();
      try {
        const res = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${sentinelToken}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ model: 'codex/gpt-6.2-sol', messages: [{ role: 'user', content: 'hi' }] }),
        });
        expect(res.status, c.name).toBe(200);
        await res.text();
        const tel = proxy.getTelemetry();
        expect(tel.billingUnresolved, c.name).toBe(true);
        expect(BigInt(tel.worstCaseHeldMicroUsd), c.name).toBeGreaterThan(0n);
        expect(tel.settledMicroUsd, c.name).toBe('0');
        expect(tel.activeReservedMicroUsd, c.name).toBe('0');
      } finally {
        await proxy.close();
      }
    }
  });

  it('F-004: holds reservation in worstCaseHeldMicroUsd, leaves settledMicroUsd and settledPaidRequestCount at 0, reports observedOverrunMicroUsd, and renders Markdown', async () => {
    let upstreamCalls = 0;
    const proxy = new CodexProbeMeteredProxy({
      upstreamBaseUrl: 'http://127.0.0.1:3425/v1',
      realApiKey: 'sk-f004-overrun',
      defaultModel: 'codex/gpt-6.2-sol',
      sessionBudgetMicroUsd: 5_000_000n as never,
      subProbeBudgetMicroUsd: 2_000_000n as never,
      maxRequests: 5,
      listenHost: '127.0.0.1',
      fetchFn: async () => {
        upstreamCalls += 1;
        return new Response(
          JSON.stringify({
            id: 'resp_overrun',
            status: 'completed',
            // 1,000,000 * 2 + 500,000 * 10 = 7,000,000 micro-USD (> reservation)
            usage: { input_tokens: 1_000_000, output_tokens: 500_000 },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      },
    });

    const { port, sentinelToken } = await proxy.start();
    try {
      proxy.setActiveSubProbe('subprobe-overrun');
      const res = await fetch(`http://127.0.0.1:${port}/v1/responses`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${sentinelToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ model: 'codex/gpt-6.2-sol', input: 'hi', max_output_tokens: 1 }),
      });
      expect(res.status).toBe(200);
      await res.text();

      const tel = proxy.getTelemetry();
      const sp = tel.subProbes.find((s) => s.subProbeId === 'subprobe-overrun');
      expect(tel.billingUnresolved).toBe(true);
      expect(tel.billingUnresolvedReason).toContain('7000000');
      expect(tel.settledMicroUsd).toBe('0');
      expect(tel.activeReservedMicroUsd).toBe('0');
      expect(BigInt(tel.worstCaseHeldMicroUsd)).toBeGreaterThan(0n);
      expect(tel.observedOverrunMicroUsd).toBe('7000000');
      expect(tel.totalInputTokens).toBe(1_000_000);
      expect(tel.totalOutputTokens).toBe(500_000);
      expect(sp?.settledPaidRequestCount).toBe(0);
      expect(sp?.settledMicroUsd).toBe('0');
      expect(sp?.activeReservedMicroUsd).toBe('0');
      expect(sp?.worstCaseHeldMicroUsd).toBe(tel.worstCaseHeldMicroUsd);
      expect(sp?.observedOverrunMicroUsd).toBe('7000000');
      expect(sp?.billingUnresolved).toBe(true);

      // Subsequent paid call is blocked fail-closed with 0 additional upstream calls
      const blocked = await fetch(`http://127.0.0.1:${port}/v1/responses`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${sentinelToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ model: 'codex/gpt-6.2-sol', input: 'blocked' }),
      });
      expect(blocked.status).toBe(402);
      expect(upstreamCalls).toBe(1);

      const md = formatPhase0ProbeReportMarkdown({
        generatedAt: '2026-12-11T02:00:00.000Z',
        host: {
          osPlatform: 'win32',
          osRelease: '10',
          osArch: 'x64',
          nodeVersion: 'v24.20.0',
          pnpmVersion: '10.34.9',
          dockerVersion: '29.8.2',
          postgresVersion: '16.16',
          pgvectorVersion: '0.8.7',
          sandboxImage: 'python:3.11-alpine',
        },
        sandbox: {
          status: 'PASSED',
          image: 'python:3.11-alpine',
          totalDurationMs: 10,
          checks: [],
          orphanContainersRemaining: 0,
        },
        codingCli: {
          status: 'FAILED',
          gitVersion: 'git 2.56',
          gitWorktreeSupported: 'supported',
          durationMs: 10,
          runtimes: [
            {
              cli: 'codex',
              availability: 'unsupported',
              detail: 'overrun',
              capabilities: {
                runtimeId: 'codex',
                lifecycle: {
                  start: 'supported',
                  status: 'supported',
                  events: 'supported',
                  checkpoint: 'unsupported',
                  resume: 'unsupported',
                  cancel: 'supported',
                  artifacts: 'supported',
                  usage: 'unknown',
                  health: 'supported',
                  cleanup: 'supported',
                },
              },
              liveCodexProbe: {
                probeSessionId: 'blk-e04-overrun',
                executedAt: '2026-12-11T02:00:00.000Z',
                durationMs: 10,
                image: DEFAULT_CODEX_SANDBOX_IMAGE,
                imageDigest: `sha256:${'a'.repeat(64)}`,
                codexVersion: 'codex-cli 0.172.0',
                model: 'codex/gpt-6.2-sol',
                upstreamBaseUrl: 'http://127.0.0.1:3425/v1',
                sessionBudgetMicroUsd: '5000000',
                subProbeBudgetMicroUsd: '2000000',
                maxRequests: 10,
                isolationVerified: true,
                isolationDetail: '{}',
                totalRequests: tel.totalRequests,
                paidRequests: tel.paidRequests,
                totalInputTokens: tel.totalInputTokens,
                totalOutputTokens: tel.totalOutputTokens,
                settledMicroUsd: tel.settledMicroUsd,
                worstCaseHeldMicroUsd: tel.worstCaseHeldMicroUsd,
                observedOverrunMicroUsd: tel.observedOverrunMicroUsd,
                billingUnresolved: tel.billingUnresolved,
                orphanContainersRemaining: 0,
                leakedTempDirs: 0,
                unresolvedCapabilities: ['usage'],
                conclusiveZeroUnknown: false,
                subProbes: tel.subProbes,
                capabilitiesDetail: [],
              },
            },
          ],
        },
        model: {
          status: 'SKIPPED_NO_LIVE_AUTH',
          provider: 'openai-compatible',
          model: 'codex/gpt-6.2-sol',
          baseUrl: 'http://127.0.0.1:3425/v1',
          allowLiveFlagSet: false,
          credentialsPresent: false,
          reason: 'offline',
          durationMs: 0,
        },
        reportMarkdownPath: 'docs/evidence/phase-0-probe-report.md',
      });
      expect(md).toContain('observedOverrunMicroUsd=`7000000`');
      expect(md).toContain('| `subprobe-overrun` |');
      expect(md).toContain('| `7000000` | `true` |');
    } finally {
      await proxy.close();
    }
  });

  it('F-005: rejects SSE sniffing on mislabeled responses and enforces exact text/event-stream media type', async () => {
    const validSse = [
      `event: response.completed\ndata: ${JSON.stringify({
        type: 'response.completed',
        response: { status: 'completed', usage: { input_tokens: 100, output_tokens: 10 } },
      })}\n\n`,
    ].join('');
    const oversizedLineSse = `data: {"pad":"${'x'.repeat(270 * 1024)}"}\n\n${validSse}`;

    for (const ct of [
      'text/plain',
      'application/json',
      'application/x-event-stream',
      'text/plain; note=text/event-stream',
    ]) {
      expect(parseUpstreamUsageFromBody(validSse, ct, '/responses'), ct).toBeUndefined();
    }
    expect(
      parseUpstreamUsageFromBody(validSse, 'text/event-stream', '/responses', {
        allowSseFallback: false,
      }),
    ).toBeUndefined();
    expect(
      parseUpstreamUsageFromBody(validSse, 'text/event-stream; charset=utf-8', '/responses'),
    ).toEqual({ inputTokens: 100, outputTokens: 10 });

    let mode: { ct: string; body: string } = { ct: 'text/plain', body: validSse };
    const upstream = createServer((_req, res) => {
      res.writeHead(200, { 'content-type': mode.ct });
      res.end(mode.body);
    });
    await new Promise<void>((r) => upstream.listen(0, '127.0.0.1', () => r()));
    const upAddr = upstream.address();
    const upPort = typeof upAddr === 'object' && upAddr ? upAddr.port : 0;

    try {
      for (const scenario of [
        { ct: 'text/plain', body: validSse },
        { ct: 'application/json', body: validSse },
        { ct: 'application/x-event-stream', body: validSse },
        { ct: 'text/plain; note=text/event-stream', body: oversizedLineSse },
      ]) {
        mode = scenario;
        const proxy = new CodexProbeMeteredProxy({
          upstreamBaseUrl: `http://127.0.0.1:${upPort}/v1`,
          realApiKey: 'sk-f005-mislabeled',
          defaultModel: 'codex/gpt-6.2-sol',
          sessionBudgetMicroUsd: 5_000_000n as never,
          subProbeBudgetMicroUsd: 2_000_000n as never,
          maxRequests: 5,
          listenHost: '127.0.0.1',
        });
        const { port, sentinelToken } = await proxy.start();
        try {
          const res = await fetch(`http://127.0.0.1:${port}/v1/responses`, {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${sentinelToken}`,
              'Content-Type': 'application/json',
            },
            body: JSON.stringify({ model: 'codex/gpt-6.2-sol', input: 'hi' }),
          });
          expect(res.status, scenario.ct).toBe(200);
          await res.text();
          const tel = proxy.getTelemetry();
          expect(tel.billingUnresolved, scenario.ct).toBe(true);
          expect(BigInt(tel.worstCaseHeldMicroUsd), scenario.ct).toBeGreaterThan(0n);
          expect(tel.settledMicroUsd, scenario.ct).toBe('0');
          expect(tel.activeReservedMicroUsd, scenario.ct).toBe('0');
        } finally {
          await proxy.close();
        }
      }
    } finally {
      await new Promise<void>((r) => upstream.close(() => r()));
    }
  });

  it('F-006: counts confirmed post-receipt aborts independently of settlement and settles complete terminal SSE frame on proxy-initiated abort', async () => {
    const openUpstreamResponses = new Set<import('node:http').ServerResponse>();
    let sendTerminalFrame = true;
    const upstream = createServer((_req, res) => {
      openUpstreamResponses.add(res);
      res.on('close', () => openUpstreamResponses.delete(res));
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      if (sendTerminalFrame) {
        res.write(
          `event: response.completed\ndata: ${JSON.stringify({
            type: 'response.completed',
            response: {
              id: 'resp_term_before_proxy_abort',
              status: 'completed',
              usage: { input_tokens: 1_000, output_tokens: 25 },
            },
          })}\n\n`,
        );
      } else {
        res.write('event: response.created\ndata: {"type":"response.created"}\n\n');
      }
      // Keep upstream connection open so proxy-initiated abort triggers mid-stream transport abort
    });
    await new Promise<void>((r) => upstream.listen(0, '127.0.0.1', () => r()));
    const upAddr = upstream.address();
    const upPort = typeof upAddr === 'object' && upAddr ? upAddr.port : 0;

    try {
      // Case 1: Complete terminal frame received -> proxy.abortInFlightRequests() increments abort counters AND settles spend cleanly
      sendTerminalFrame = true;
      const proxySettledOnAbort = new CodexProbeMeteredProxy({
        upstreamBaseUrl: `http://127.0.0.1:${upPort}/v1`,
        realApiKey: 'sk-f006-loopback-settled',
        defaultModel: 'codex/gpt-6.2-sol',
        sessionBudgetMicroUsd: 5_000_000n as never,
        subProbeBudgetMicroUsd: 2_000_000n as never,
        maxRequests: 5,
        listenHost: '127.0.0.1',
      });
      const s1 = await proxySettledOnAbort.start();
      try {
        proxySettledOnAbort.setActiveSubProbe('subprobe-abort-after-frame');
        const res = await fetch(`http://127.0.0.1:${s1.port}/v1/responses`, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${s1.sentinelToken}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ model: 'codex/gpt-6.2-sol', input: 'complete-then-hang' }),
        });
        const reader = res.body!.getReader();
        const firstChunk = await reader.read();
        expect(new TextDecoder().decode(firstChunk.value)).toContain('response.completed');
        const abortedCount = proxySettledOnAbort.abortInFlightRequests('cancel-after-terminal');
        expect(abortedCount).toBe(1);
        while (!(await reader.read().catch(() => ({ done: true }))).done) {
          // drain until proxy closes
        }
        await proxySettledOnAbort.waitForInFlightIdle(2_000);

        const tel1 = proxySettledOnAbort.getTelemetry();
        const sp1 = tel1.subProbes.find((s) => s.subProbeId === 'subprobe-abort-after-frame');
        expect(tel1.abortedRequests).toBeGreaterThanOrEqual(1);
        expect(tel1.paidReceiptConfirmedAborts).toBe(1);
        expect(sp1?.paidReceiptConfirmedAborts).toBe(1);
        expect(tel1.billingUnresolved).toBe(false);
        // 1000*2 + 25*10 = 2250 micro-USD
        expect(tel1.settledMicroUsd).toBe('2250');
        expect(tel1.worstCaseHeldMicroUsd).toBe('0');
        expect(tel1.activeReservedMicroUsd).toBe('0');
      } finally {
        await proxySettledOnAbort.close();
      }

      // Case 2: Incomplete frame -> proxy.abortInFlightRequests() increments abort counters AND holds worst-case spend
      sendTerminalFrame = false;
      const proxyIncompleteAbort = new CodexProbeMeteredProxy({
        upstreamBaseUrl: `http://127.0.0.1:${upPort}/v1`,
        realApiKey: 'sk-f006-loopback-incomplete',
        defaultModel: 'codex/gpt-6.2-sol',
        sessionBudgetMicroUsd: 5_000_000n as never,
        subProbeBudgetMicroUsd: 2_000_000n as never,
        maxRequests: 5,
        listenHost: '127.0.0.1',
      });
      const s2 = await proxyIncompleteAbort.start();
      try {
        const res = await fetch(`http://127.0.0.1:${s2.port}/v1/responses`, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${s2.sentinelToken}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ model: 'codex/gpt-6.2-sol', input: 'incomplete-then-hang' }),
        });
        const reader = res.body!.getReader();
        await reader.read();
        expect(proxyIncompleteAbort.abortInFlightRequests('cancel-before-terminal')).toBe(1);
        while (!(await reader.read().catch(() => ({ done: true }))).done) {
          // drain
        }
        await proxyIncompleteAbort.waitForInFlightIdle(2_000);

        const tel2 = proxyIncompleteAbort.getTelemetry();
        expect(tel2.paidReceiptConfirmedAborts).toBe(1);
        expect(tel2.abortedRequests).toBe(1);
        expect(tel2.billingUnresolved).toBe(true);
        expect(BigInt(tel2.worstCaseHeldMicroUsd)).toBeGreaterThan(0n);
        expect(tel2.settledMicroUsd).toBe('0');
        expect(tel2.activeReservedMicroUsd).toBe('0');
      } finally {
        await proxyIncompleteAbort.close();
      }
    } finally {
      for (const r of openUpstreamResponses) {
        r.destroy();
      }
      upstream.closeAllConnections?.();
      await new Promise<void>((r) => upstream.close(() => r()));
    }
  });

  it('F-007: retains paid telemetry and cleanup evidence while classifying checkpoint unknown when SP-1 workspace enumeration fails', async () => {
    const validSha = `sha256:${'7'.repeat(64)}`;
    const dockerRunner = vi.fn(async (args: readonly string[]): Promise<CodexProbeDockerResult> => {
      if (args[0] === 'image' && args[1] === 'inspect') {
        return { ok: true, exitCode: 0, stdout: validSha, stderr: '' };
      }
      if (args[0] === 'run' && args.includes('--version')) {
        return { ok: true, exitCode: 0, stdout: 'codex-cli 0.172.0', stderr: '' };
      }
      if (args[0] === 'network' && args[1] === 'inspect') {
        return {
          ok: true,
          exitCode: 0,
          stdout: JSON.stringify([
            {
              Driver: 'bridge',
              Internal: true,
              EnableIPv6: false,
              Options: { 'com.docker.network.bridge.inhibit_ipv4': 'true' },
            },
          ]),
          stderr: '',
        };
      }
      if (args[0] === 'inspect') {
        return { ok: true, exitCode: 0, stdout: '172.30.0.2', stderr: '' };
      }
      if (args[0] === 'run' && args.some((a) => a.includes('socket.create_connection'))) {
        return {
          ok: true,
          exitCode: 0,
          stdout: JSON.stringify({
            internet_1111_53: 'BLOCKED:OSError',
            internet_8888_443: 'BLOCKED:OSError',
            host_gateway_direct: 'BLOCKED:OSError',
            host_gateway_direct_proxy: 'BLOCKED:OSError',
            models_valid_sentinel: 200,
            disallowed_path_files: 403,
            invalid_sentinel_401: 401,
          }),
          stderr: '',
        };
      }
      return { ok: true, exitCode: 0, stdout: '', stderr: '' };
    });

    const fetchFn = vi.fn(async (input: string | URL | Request) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.endsWith('/responses')) {
        return new Response(
          JSON.stringify({
            id: 'resp_sp1_f007',
            status: 'completed',
            usage: { input_tokens: 1_200, output_tokens: 30 },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      return new Response(JSON.stringify({ data: [] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    });

    const containerRunner = vi.fn(
      async (req: HardenedCodexContainerRunRequest): Promise<SpawnedCodexResult> => {
        if (req.subProbeId === 'subprobe-1-core-lifecycle') {
          await fetch(`http://127.0.0.1:${req.hostProxyPort}/v1/responses`, {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${req.sentinelToken}`,
              'Content-Type': 'application/json',
            },
            body: JSON.stringify({ model: 'codex/gpt-6.2-sol', input: 'sp1' }),
          });
          await writeFile(join(req.workspaceDir, 'probe-artifact.txt'), 'OPC_PROBE_OK_v1\n', 'utf8');
          await writeFile(join(req.workspaceDir, '.opc-last-msg.txt'), 'DONE\n', 'utf8');
          return {
            exitCode: 0,
            stdout: [
              JSON.stringify({ type: 'thread.started', thread_id: 'thr_f007' }),
              JSON.stringify({ type: 'turn.started' }),
              JSON.stringify({
                type: 'turn.completed',
                usage: { input_tokens: 1_200, output_tokens: 30 },
              }),
            ].join('\n'),
            stderr: '',
            durationMs: 25,
            observedRunningState: true,
            cancelled: false,
            terminationReason: 'exited',
            statusInspectErrors: 0,
            sawActiveOperationBeforeCancel: false,
            positiveDeathConfirmed: true,
          };
        }
        if (req.subProbeId === 'subprobe-2-checkpoint-resume') {
          return {
            exitCode: 1,
            stdout: '',
            stderr: 'thread/resume failed: no rollout found for thread id thr_f007',
            durationMs: 10,
            observedRunningState: true,
            cancelled: false,
            terminationReason: 'exited',
            statusInspectErrors: 0,
            sawActiveOperationBeforeCancel: false,
            positiveDeathConfirmed: true,
          };
        }
        return {
          exitCode: null,
          stdout: '',
          stderr: '',
          durationMs: 10,
          observedRunningState: true,
          cancelled: true,
          terminationReason: 'cancelled_by_trigger',
          statusInspectErrors: 0,
          sawActiveOperationBeforeCancel: true,
          positiveDeathConfirmed: true,
          cancelTimeToDeathMs: 5,
          cancelPositiveDeathConfirmed: true,
        };
      },
    );

    const probeOutcome = await runLiveCodexProbe(
      {
        listenHost: '127.0.0.1',
        dockerRunner,
        containerRunner,
        fetchFn,
        readdirFn: async () => {
          throw Object.assign(new Error('EACCES: permission denied, scandir'), { code: 'EACCES' });
        },
      },
      validLiveEnv,
    );

    expect(probeOutcome.executed).toBe(true);
    expect(probeOutcome.lifecycle?.checkpoint).toBe('unknown');
    expect(probeOutcome.lifecycle?.cleanup).toBe('supported');
    expect(probeOutcome.lifecycle?.usage).toBe('supported');
    expect(probeOutcome.evidence?.paidRequests).toBe(1);
    expect(probeOutcome.evidence?.totalInputTokens).toBe(1_200);
    expect(probeOutcome.evidence?.totalOutputTokens).toBe(30);
    expect(BigInt(probeOutcome.evidence?.settledMicroUsd ?? '0')).toBeGreaterThan(0n);
    expect(probeOutcome.evidence?.orphanContainersRemaining).toBe(0);
    expect(probeOutcome.evidence?.leakedTempDirs).toBe(0);
    const checkpointRow = probeOutcome.evidence?.capabilitiesDetail.find(
      (c) => c.capability === 'checkpoint',
    );
    expect(checkpointRow?.detail).toContain('Workspace inspection failed');
  });

  it('F-008: proxy.close() unblocks paused loopback backpressure promptly, holds unresolved spend, clears active reservation, and rejects closing requests', async () => {
    const encoder = new TextEncoder();
    const bigDelta = 'z'.repeat(128 * 1024);
    let upstreamPulls = 0;
    let upstreamDispatchCalls = 0;

    const proxy = new CodexProbeMeteredProxy({
      upstreamBaseUrl: 'http://127.0.0.1:3425/v1',
      realApiKey: 'sk-f008-paused-close',
      defaultModel: 'codex/gpt-6.2-sol',
      sessionBudgetMicroUsd: 5_000_000n as never,
      subProbeBudgetMicroUsd: 2_000_000n as never,
      maxRequests: 10,
      maxResponseBytes: 16 * 1024 * 1024,
      listenHost: '127.0.0.1',
      fetchFn: async (_input, init) => {
        upstreamDispatchCalls += 1;
        const stream = new ReadableStream<Uint8Array>(
          {
            pull(controller) {
              if (init?.signal?.aborted) {
                return;
              }
              upstreamPulls += 1;
              controller.enqueue(
                encoder.encode(
                  `event: response.output_text.delta\ndata: {"delta":"${bigDelta}"}\n\n`,
                ),
              );
            },
            cancel() {
              // cleaned up
            },
          },
          { highWaterMark: 1 },
        );
        return new Response(stream, {
          status: 200,
          headers: { 'content-type': 'text/event-stream' },
        });
      },
    });

    const { port, sentinelToken } = await proxy.start();
    let clientReq: ReturnType<typeof httpRequest> | undefined;
    try {
      // Wait until the paused client hits backpressure inside waitForResponseDrain
      await new Promise<void>((resolvePaused, rejectPaused) => {
        clientReq = httpRequest(
          {
            hostname: '127.0.0.1',
            port,
            path: '/v1/responses',
            method: 'POST',
            headers: {
              Authorization: `Bearer ${sentinelToken}`,
              'Content-Type': 'application/json',
            },
          },
          (clientRes) => {
            clientRes.pause();
            clientRes.on('error', () => undefined);
            // Allow multiple chunks to fill kernel/Node socket buffers and hit writableNeedDrain
            setTimeout(resolvePaused, 80);
          },
        );
        clientReq.on('error', (err) => {
          // Expected when proxy destroys socket on close after pause
          if (upstreamPulls === 0) {
            rejectPaused(err);
          }
        });
        clientReq.end(JSON.stringify({ model: 'codex/gpt-6.2-sol', input: 'pause-close-test' }));
      });

      const closeStarted = Date.now();
      const closePromise = proxy.close();

      // Any request arriving during/after close cannot reserve or dispatch to upstream
      const duringOrAfterClose = await fetch(`http://127.0.0.1:${port}/v1/responses`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${sentinelToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ model: 'codex/gpt-6.2-sol', input: 'after-close' }),
      }).catch((err: unknown) => err);

      await closePromise;
      const closeElapsed = Date.now() - closeStarted;

      expect(closeElapsed).toBeLessThan(1_500);
      expect(upstreamDispatchCalls).toBe(1);
      if (duringOrAfterClose instanceof Response) {
        expect(duringOrAfterClose.status).toBe(503);
        expect(duringOrAfterClose.headers.get('connection')).toBe('close');
      }

      const tel = proxy.getTelemetry();
      expect(tel.billingUnresolved).toBe(true);
      expect(BigInt(tel.worstCaseHeldMicroUsd)).toBeGreaterThan(0n);
      expect(tel.activeReservedMicroUsd).toBe('0');
      expect(proxy.inFlightCount).toBe(0);
    } finally {
      clientReq?.destroy();
      await proxy.close();
    }
  });

  it('F-009: requires fresh post-exit label check after observed child exit and leaves death unconfirmed on pre-exit empty -> post-exit nonempty or ignored SIGKILL', async () => {
    const tempWs = await mkdtemp(join(tmpdir(), 'opc-f009-'));
    try {
      // (a) Early pre-exit label query returns '', then post-exit label query returns nonempty container ID -> positiveDeathConfirmed === false + workspace blocked
      const childA = createFakeChildProcess();
      const spawnFnA = vi.fn(() => childA) as unknown as typeof import('node:child_process').spawn;
      let psCountA = 0;
      const dockerRunA = vi.fn(async (args: readonly string[]): Promise<CodexProbeDockerResult> => {
        if (args[0] === 'ps') {
          psCountA += 1;
          if (psCountA === 1) {
            // Early pre-exit check returns empty '' (simulating transient/race empty result)
            return { ok: true, exitCode: 0, stdout: '', stderr: '' };
          }
          // Fresh post-exit checks return nonempty container ID
          return { ok: true, exitCode: 0, stdout: 'zombie-container-123', stderr: '' };
        }
        return { ok: true, exitCode: 0, stdout: '', stderr: '' };
      });
      childA.kill.mockImplementation(() => {
        queueMicrotask(() => childA.emit('close', 1));
      });

      const resA = await runHardenedCodexContainer({
        subProbeId: 'subprobe-3-cancel',
        image: `sha256:${'a'.repeat(64)}`,
        networkName: 'net-a',
        containerName: 'cnt-a',
        sessionId: 'sess-a',
        runId: 'run-a',
        workspaceDir: tempWs,
        sentinelToken: 'tok-a',
        hostProxyPort: 12345,
        containerProxyBaseUrl: 'http://127.0.0.1:18080/v1',
        codexArgs: ['exec', '--version'],
        timeoutMs: 30,
        childCloseGraceMs: 30,
        dockerRun: dockerRunA,
        spawnFn: spawnFnA,
      });
      expect(psCountA).toBeGreaterThanOrEqual(2);
      expect(resA.positiveDeathConfirmed).toBe(false);
      expect(resA.cancelPositiveDeathConfirmed).toBe(false);

      // Verify workspace access is blocked in runLiveCodexProbe when runHardenedCodexContainer sees pre-exit '' -> post-exit nonempty
      let sp1WsCaptured = '';
      const validSha = `sha256:${'b'.repeat(64)}`;
      const dockerRunnerForProbe = vi.fn(async (args: readonly string[]): Promise<CodexProbeDockerResult> => {
        if (args[0] === 'image' && args[1] === 'inspect') {
          return { ok: true, exitCode: 0, stdout: validSha, stderr: '' };
        }
        if (args[0] === 'run' && args.includes('--version')) {
          return { ok: true, exitCode: 0, stdout: 'codex-cli 0.172.0', stderr: '' };
        }
        if (args[0] === 'network' && args[1] === 'inspect') {
          return {
            ok: true,
            exitCode: 0,
            stdout: JSON.stringify([
              {
                Driver: 'bridge',
                Internal: true,
                EnableIPv6: false,
                Options: { 'com.docker.network.bridge.inhibit_ipv4': 'true' },
              },
            ]),
            stderr: '',
          };
        }
        if (args[0] === 'inspect') {
          return { ok: true, exitCode: 0, stdout: '172.30.0.2', stderr: '' };
        }
        if (args[0] === 'run' && args.some((a) => a.includes('socket.create_connection'))) {
          return {
            ok: true,
            exitCode: 0,
            stdout: JSON.stringify({
              internet_1111_53: 'BLOCKED:OSError',
              internet_8888_443: 'BLOCKED:OSError',
              host_gateway_direct: 'BLOCKED:OSError',
              host_gateway_direct_proxy: 'BLOCKED:OSError',
              models_valid_sentinel: 200,
              disallowed_path_files: 403,
              invalid_sentinel_401: 401,
            }),
            stderr: '',
          };
        }
        return { ok: true, exitCode: 0, stdout: '', stderr: '' };
      });
      const probeWithUnconfirmedDeath = await runLiveCodexProbe(
        {
          listenHost: '127.0.0.1',
          dockerRunner: dockerRunnerForProbe,
          containerRunner: async (req) => {
            if (req.subProbeId === 'subprobe-1-core-lifecycle') {
              sp1WsCaptured = req.workspaceDir;
              await writeFile(join(req.workspaceDir, 'probe-artifact.txt'), 'OPC_PROBE_OK_v1\n', 'utf8');
              return await runHardenedCodexContainer({
                ...req,
                timeoutMs: 25,
                childCloseGraceMs: 25,
                dockerRun: dockerRunA,
                spawnFn: (() => {
                  psCountA = 0;
                  const c = createFakeChildProcess();
                  c.kill.mockImplementation(() => queueMicrotask(() => c.emit('close', 1)));
                  return c;
                }) as unknown as typeof import('node:child_process').spawn,
              });
            }
            return {
              exitCode: null,
              stdout: '',
              stderr: '',
              durationMs: 10,
              observedRunningState: false,
              cancelled: true,
              terminationReason: 'cancelled_by_trigger',
              statusInspectErrors: 0,
              sawActiveOperationBeforeCancel: false,
              positiveDeathConfirmed: false,
            };
          },
        },
        validLiveEnv,
      );
      expect(probeWithUnconfirmedDeath.lifecycle?.artifacts).toBe('unknown');
      expect(probeWithUnconfirmedDeath.lifecycle?.checkpoint).toBe('unknown');
      expect(existsSync(sp1WsCaptured)).toBe(true);
      await rm(sp1WsCaptured, { recursive: true, force: true }).catch(() => undefined);

      // (b) Stalled child ignoring SIGKILL even when docker ps returns '' -> bounded wait, positiveDeathConfirmed === false
      const childB = createFakeChildProcess();
      const spawnFnB = vi.fn(() => childB) as unknown as typeof import('node:child_process').spawn;
      const dockerRunB = vi.fn(async (): Promise<CodexProbeDockerResult> => ({
        ok: true,
        exitCode: 0,
        stdout: '',
        stderr: '',
      }));
      const startedB = Date.now();
      const resB = await runHardenedCodexContainer({
        subProbeId: 'subprobe-3-cancel',
        image: `sha256:${'c'.repeat(64)}`,
        networkName: 'net-b',
        containerName: 'cnt-b',
        sessionId: 'sess-b',
        runId: 'run-b',
        workspaceDir: tempWs,
        sentinelToken: 'tok-b',
        hostProxyPort: 12345,
        containerProxyBaseUrl: 'http://127.0.0.1:18080/v1',
        codexArgs: ['exec', '--version'],
        timeoutMs: 25,
        childCloseGraceMs: 25,
        dockerRun: dockerRunB,
        spawnFn: spawnFnB,
      });
      expect(Date.now() - startedB).toBeLessThan(1_000);
      expect(childB.kill).toHaveBeenCalledWith('SIGKILL');
      expect(resB.positiveDeathConfirmed).toBe(false);

      // (c) Child exits on SIGKILL and fresh post-exit label check returns empty '' -> positiveDeathConfirmed === true
      const childC = createFakeChildProcess();
      const spawnFnC = vi.fn(() => childC) as unknown as typeof import('node:child_process').spawn;
      childC.kill.mockImplementation(() => {
        queueMicrotask(() => childC.emit('close', null));
      });
      const resC = await runHardenedCodexContainer({
        subProbeId: 'subprobe-3-cancel',
        image: `sha256:${'d'.repeat(64)}`,
        networkName: 'net-c',
        containerName: 'cnt-c',
        sessionId: 'sess-c',
        runId: 'run-c',
        workspaceDir: tempWs,
        sentinelToken: 'tok-c',
        hostProxyPort: 12345,
        containerProxyBaseUrl: 'http://127.0.0.1:18080/v1',
        codexArgs: ['exec', '--version'],
        timeoutMs: 25,
        childCloseGraceMs: 25,
        dockerRun: dockerRunB,
        spawnFn: spawnFnC,
      });
      expect(resC.positiveDeathConfirmed).toBe(true);
      expect(resC.cancelPositiveDeathConfirmed).toBe(true);
    } finally {
      await rm(tempWs, { recursive: true, force: true });
    }
  });
});

describe('CrossVerify Audit (aud_2663b297c821d80e) Round 2 Fixes F-001, F-009, F-010, F-011', () => {
  const validLiveEnv: Record<string, string> = {
    OPC_PROBE_ALLOW_LIVE_CODEX: '1',
    OPC_MODEL_BASE_URL: 'http://127.0.0.1:3425/v1',
    OPC_MODEL_API_KEY: 'sk-round2-host-key',
    OPC_CODEX_PROBE_SESSION_BUDGET_USD: '5.00',
    OPC_CODEX_PROBE_SUBPROBE_BUDGET_USD: '2.00',
    OPC_CODEX_PROBE_MAX_REQUESTS: '10',
  };

  function createIsolationPassingDockerMock(
    validSha: string,
    commandsLog: string[][] = [],
    options?: {
      readonly hitUnpaidModelsOnIso?: boolean;
    },
  ) {
    let relayTargetPort: number | undefined;
    return vi.fn(async (args: readonly string[]): Promise<CodexProbeDockerResult> => {
      commandsLog.push([...args]);
      if (args[0] === 'image' && args[1] === 'inspect') {
        return { ok: true, exitCode: 0, stdout: validSha, stderr: '' };
      }
      if (args[0] === 'run' && args.includes('--version')) {
        return { ok: true, exitCode: 0, stdout: 'codex-cli 0.172.0', stderr: '' };
      }
      if (args[0] === 'network' && args[1] === 'inspect') {
        return {
          ok: true,
          exitCode: 0,
          stdout: JSON.stringify([
            {
              Driver: 'bridge',
              Internal: true,
              EnableIPv6: false,
              Options: { 'com.docker.network.bridge.inhibit_ipv4': 'true' },
              IPAM: { Config: [{ Subnet: '172.30.0.0/16' }] },
            },
          ]),
          stderr: '',
        };
      }
      if (args[0] === 'run' && args.includes('-d')) {
        const script = args[args.length - 1] ?? '';
        const portMatch = /TARGET = \('host\.docker\.internal', (\d+)\)/.exec(script);
        if (portMatch) {
          relayTargetPort = Number(portMatch[1]);
        }
        return { ok: true, exitCode: 0, stdout: 'relay-cid', stderr: '' };
      }
      if (args[0] === 'inspect') {
        return { ok: true, exitCode: 0, stdout: '172.30.0.2', stderr: '' };
      }
      if (args[0] === 'run' && args.some((a) => a.includes('socket.create_connection'))) {
        if (options?.hitUnpaidModelsOnIso && relayTargetPort !== undefined) {
          const script = args[args.length - 1] ?? '';
          const tokMatch = /'models_valid_sentinel'\] = check_http\([^,]+,\s*"([^"]+)"\)/.exec(script);
          if (tokMatch) {
            await fetch(`http://127.0.0.1:${relayTargetPort}/v1/models`, {
              headers: { Authorization: `Bearer ${tokMatch[1]}` },
            }).catch(() => undefined);
          }
        }
        return {
          ok: true,
          exitCode: 0,
          stdout: JSON.stringify({
            internet_1111_53: 'BLOCKED:OSError',
            internet_8888_443: 'BLOCKED:OSError',
            internal_subnet_gw_0_upstream: 'BLOCKED:OSError',
            internal_subnet_gw_0_proxy: 'BLOCKED:OSError',
            host_gateway_direct: 'BLOCKED:OSError',
            host_gateway_direct_proxy: 'BLOCKED:OSError',
            models_valid_sentinel: 200,
            disallowed_path_files: 403,
            invalid_sentinel_401: 401,
          }),
          stderr: '',
        };
      }
      return { ok: true, exitCode: 0, stdout: '', stderr: '' };
    });
  }

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('Round 2 F-001: preserves health, imageDigest, isolation, and cleanup evidence on thrown SP-1 preparation & launch failures', async () => {
    childProcessMocks.execFileCustom.mockImplementation(async (bin: string, args: readonly string[]) => {
      if (bin === 'git' && args[0] === '--version') {
        return { stdout: 'git version 2.50.0\n', stderr: '' };
      }
      if (bin === 'git' && args.includes('worktree')) {
        return { stdout: 'worktree d:/Project/OPC\nHEAD abcdef\n', stderr: '' };
      }
      throw new Error(`Unexpected execFile in Round 2 F-001 test: ${bin} ${args.join(' ')}`);
    });

    const validSha = `sha256:${'f'.repeat(64)}`;
    const locateNoop = vi.fn(async () => undefined);

    // (a) SP-1 workspace creation (mkdtempFn) rejects after version + isolation succeed
    const commandsA: string[][] = [];
    const dockerRunnerA = createIsolationPassingDockerMock(validSha, commandsA, {
      hitUnpaidModelsOnIso: true,
    });
    const fetchSpyA = vi.fn(async (_input: string | URL | Request) =>
      new Response(JSON.stringify({ data: [] }), { status: 200 }),
    );
    const containerRunnerA = vi.fn();

    const cliResA = await runCodingCliProbe(
      'd:/Project/OPC',
      {
        listenHost: '127.0.0.1',
        dockerRunner: dockerRunnerA,
        fetchFn: fetchSpyA,
        containerRunner: containerRunnerA,
        mkdtempFn: async () => {
          throw Object.assign(new Error('EACCES: permission denied, mkdtemp'), { code: 'EACCES' });
        },
      },
      { env: validLiveEnv, locateExecutableFn: locateNoop },
    );

    expect(cliResA.status).toBe('FAILED');
    const codexA = cliResA.runtimes.find((r) => r.cli === 'codex');
    expect(codexA?.availability).toBe('unsupported');
    expect(codexA?.liveProbeFailed).toBe(true);
    expect(codexA?.capabilities.lifecycle.health).toBe('supported');
    expect(codexA?.capabilities.lifecycle.cleanup).toBe('supported');
    expect(codexA?.capabilities.lifecycle.start).toBe('unknown');
    expect(codexA?.liveCodexProbe).toBeDefined();
    expect(codexA?.liveCodexProbe?.coreLaunchFailed).toBe(true);
    expect(codexA?.liveCodexProbe?.launchFailureDetail).toContain('SP-1 workspace preparation failed');
    expect(codexA?.liveCodexProbe?.launchFailureDetail).toContain('EACCES');
    expect(codexA?.liveCodexProbe?.imageDigest).toBe(validSha);
    expect(codexA?.liveCodexProbe?.isolationVerified).toBe(true);
    expect(codexA?.liveCodexProbe?.totalRequests).toBe(1);
    expect(codexA?.liveCodexProbe?.paidRequests).toBe(0);
    expect(codexA?.liveCodexProbe?.orphanContainersRemaining).toBe(0);
    expect(codexA?.liveCodexProbe?.leakedTempDirs).toBe(0);
    expect(codexA?.liveCodexProbe?.capabilitiesDetail).toHaveLength(10);
    expect(containerRunnerA).not.toHaveBeenCalled();
    expect(fetchSpyA).toHaveBeenCalledTimes(1);
    expect(String(fetchSpyA.mock.calls[0]?.[0])).toMatch(/\/v1\/models$/);
    expect(commandsA.some((c) => c[0] === 'rm' && c[1] === '-f')).toBe(true);
    expect(commandsA.some((c) => c[0] === 'network' && c[1] === 'rm')).toBe(true);

    // (b) SP-1 container launch preparation throws (e.g. native Linux non-root argument validation)
    const commandsB: string[][] = [];
    const dockerRunnerB = createIsolationPassingDockerMock(validSha, commandsB, {
      hitUnpaidModelsOnIso: true,
    });
    const fetchSpyB = vi.fn(async (_input: string | URL | Request) =>
      new Response(JSON.stringify({ data: [] }), { status: 200 }),
    );
    let sp1WorkspaceSeen = '';

    const cliResB = await runCodingCliProbe(
      'd:/Project/OPC',
      {
        listenHost: '127.0.0.1',
        dockerRunner: dockerRunnerB,
        fetchFn: fetchSpyB,
        containerRunner: async (req) => {
          sp1WorkspaceSeen = req.workspaceDir;
          buildHardenedCodexDockerArgs({
            image: req.image,
            networkName: req.networkName,
            containerName: req.containerName,
            sessionId: req.sessionId,
            runId: req.runId,
            workspaceDir: req.workspaceDir,
            sentinelToken: req.sentinelToken,
            codexArgs: req.codexArgs,
            platform: 'linux',
            linuxUserSpec: undefined,
          });
          throw new Error('unreachable');
        },
      },
      { env: validLiveEnv, locateExecutableFn: locateNoop },
    );

    expect(cliResB.status).toBe('FAILED');
    const codexB = cliResB.runtimes.find((r) => r.cli === 'codex');
    expect(codexB?.availability).toBe('unsupported');
    expect(codexB?.liveProbeFailed).toBe(true);
    expect(codexB?.capabilities.lifecycle.health).toBe('supported');
    expect(codexB?.capabilities.lifecycle.cleanup).toBe('supported');
    expect(codexB?.liveCodexProbe?.coreLaunchFailed).toBe(true);
    expect(codexB?.liveCodexProbe?.launchFailureDetail).toContain(
      'SP-1 hardened container launch preparation failed',
    );
    expect(codexB?.liveCodexProbe?.launchFailureDetail).toContain('non-root --user');
    expect(codexB?.liveCodexProbe?.imageDigest).toBe(validSha);
    expect(codexB?.liveCodexProbe?.isolationVerified).toBe(true);
    expect(codexB?.liveCodexProbe?.totalRequests).toBe(1);
    expect(codexB?.liveCodexProbe?.paidRequests).toBe(0);
    expect(codexB?.liveCodexProbe?.orphanContainersRemaining).toBe(0);
    expect(codexB?.liveCodexProbe?.leakedTempDirs).toBe(0);
    expect(existsSync(sp1WorkspaceSeen)).toBe(false);
    expect(fetchSpyB).toHaveBeenCalledTimes(1);
    expect(String(fetchSpyB.mock.calls[0]?.[0])).toMatch(/\/v1\/models$/);

    // (c) Direct runLiveCodexProbe still throws VALIDATION_ERROR on docker image inspect failure
    await expect(
      runLiveCodexProbe(
        {
          listenHost: '127.0.0.1',
          dockerRunner: async () => ({
            ok: false,
            exitCode: 1,
            stdout: '',
            stderr: 'No such image',
          }),
        },
        validLiveEnv,
      ),
    ).rejects.toMatchObject({ name: 'OpcError', code: 'VALIDATION_ERROR' });
  });

  it('Round 2 F-009: does not treat spawned child error as observed exit, preserves bounded grace wait, and handles pre-spawn errors cleanly', async () => {
    const tempWs = await mkdtemp(join(tmpdir(), 'opc-r2-f009-'));
    try {
      // (a) Spawned child (pid assigned + 'spawn' emitted) emits 'error' on kill without 'exit'/'close'
      const spawnedChild = createFakeChildProcess() as EventEmitter & {
        pid?: number;
        stdout: EventEmitter;
        stderr: EventEmitter;
        kill: ReturnType<typeof vi.fn>;
      };
      spawnedChild.pid = 4242;
      spawnedChild.kill.mockImplementation(() => {
        spawnedChild.emit('error', new Error('kill EPERM'));
      });
      const spawnFnA = vi.fn(() => {
        queueMicrotask(() => spawnedChild.emit('spawn'));
        return spawnedChild;
      }) as unknown as typeof import('node:child_process').spawn;
      const dockerRunOk = vi.fn(async (): Promise<CodexProbeDockerResult> => ({
        ok: true,
        exitCode: 0,
        stdout: '',
        stderr: '',
      }));

      const startedA = Date.now();
      const resA = await runHardenedCodexContainer({
        subProbeId: 'subprobe-3-cancel',
        image: `sha256:${'a'.repeat(64)}`,
        networkName: 'net-r2-f009-a',
        containerName: 'cnt-r2-f009-a',
        sessionId: 'sess-r2-f009-a',
        runId: 'run-r2-f009-a',
        workspaceDir: tempWs,
        sentinelToken: 'tok-a',
        hostProxyPort: 12345,
        containerProxyBaseUrl: 'http://127.0.0.1:18080/v1',
        codexArgs: ['exec', '--version'],
        timeoutMs: 30,
        childCloseGraceMs: 30,
        dockerRun: dockerRunOk,
        spawnFn: spawnFnA,
      });

      expect(Date.now() - startedA).toBeLessThan(1_000);
      expect(spawnedChild.kill).toHaveBeenCalledWith('SIGKILL');
      expect(resA.childObservedExited).toBe(false);
      expect(resA.positiveDeathConfirmed).toBe(false);
      expect(resA.cancelPositiveDeathConfirmed).toBe(false);
      expect(resA.stderr).toContain('kill EPERM');

      // Verify runLiveCodexProbe blocks workspace access/deletion when spawned child only emits 'error'
      let sp3WsCaptured = '';
      const validSha = `sha256:${'b'.repeat(64)}`;
      const probeUnconfirmed = await runLiveCodexProbe(
        {
          listenHost: '127.0.0.1',
          dockerRunner: createIsolationPassingDockerMock(validSha),
          containerRunner: async (req) => {
            if (req.subProbeId === 'subprobe-3-cancel') {
              sp3WsCaptured = req.workspaceDir;
              const childC = createFakeChildProcess() as EventEmitter & {
                pid?: number;
                stdout: EventEmitter;
                stderr: EventEmitter;
                kill: ReturnType<typeof vi.fn>;
              };
              childC.pid = 5151;
              childC.kill.mockImplementation(() => {
                childC.emit('error', new Error('kill ESRCH'));
              });
              return await runHardenedCodexContainer({
                ...req,
                timeoutMs: 25,
                childCloseGraceMs: 25,
                dockerRun: dockerRunOk,
                spawnFn: (() => {
                  queueMicrotask(() => childC.emit('spawn'));
                  return childC;
                }) as unknown as typeof import('node:child_process').spawn,
              });
            }
            return {
              exitCode: 0,
              stdout: JSON.stringify({ type: 'turn.completed' }),
              stderr: '',
              durationMs: 5,
              observedRunningState: true,
              cancelled: false,
              terminationReason: 'exited',
              statusInspectErrors: 0,
              sawActiveOperationBeforeCancel: false,
              positiveDeathConfirmed: true,
            };
          },
        },
        validLiveEnv,
      );
      expect(probeUnconfirmed.lifecycle?.cancel).toBe('unknown');
      expect(existsSync(sp3WsCaptured)).toBe(true);
      await rm(sp3WsCaptured, { recursive: true, force: true }).catch(() => undefined);

      // (b) Pre-spawn error (pid === undefined, emits 'error' before 'spawn') settles immediately & cleans up
      const unspawnedChild = createFakeChildProcess();
      const spawnFnB = vi.fn(() => {
        queueMicrotask(() => unspawnedChild.emit('error', new Error('spawn docker ENOENT')));
        return unspawnedChild;
      }) as unknown as typeof import('node:child_process').spawn;
      const startedB = Date.now();
      const resB = await runHardenedCodexContainer({
        subProbeId: 'subprobe-1-core-lifecycle',
        image: `sha256:${'c'.repeat(64)}`,
        networkName: 'net-r2-f009-b',
        containerName: 'cnt-r2-f009-b',
        sessionId: 'sess-r2-f009-b',
        runId: 'run-r2-f009-b',
        workspaceDir: tempWs,
        sentinelToken: 'tok-b',
        hostProxyPort: 12345,
        containerProxyBaseUrl: 'http://127.0.0.1:18080/v1',
        codexArgs: ['exec', '--version'],
        timeoutMs: 5_000,
        childCloseGraceMs: 5_000,
        dockerRun: dockerRunOk,
        spawnFn: spawnFnB,
      });

      expect(Date.now() - startedB).toBeLessThan(1_000);
      expect(resB.terminationReason).toBe('spawn_error');
      expect(resB.exitCode).toBe(1);
      expect(resB.childObservedExited).toBe(false);
      expect(resB.positiveDeathConfirmed).toBe(true);
      expect(resB.stderr).toContain('spawn docker ENOENT');
    } finally {
      await rm(tempWs, { recursive: true, force: true });
    }
  });

  it('Round 2 F-010: attributes cancel only to cancel-triggered paid aborts, never prior client disconnects (loopback server)', async () => {
    const openUpstreamResponses = new Set<import('node:http').ServerResponse>();
    const upstreamServer = createServer((_req, res) => {
      openUpstreamResponses.add(res);
      res.on('close', () => openUpstreamResponses.delete(res));
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(
        `event: response.completed\ndata: ${JSON.stringify({
          type: 'response.completed',
          response: {
            id: 'resp_r2_f010',
            status: 'completed',
            usage: { input_tokens: 100, output_tokens: 10 },
          },
        })}\n\n`,
      );
      // Keep upstream HTTP response open so client disconnect or proxy abort triggers transport abort
    });
    await new Promise<void>((r) => upstreamServer.listen(0, '127.0.0.1', () => r()));
    const upAddr = upstreamServer.address();
    const upPort = typeof upAddr === 'object' && upAddr ? upAddr.port : 0;
    const loopbackEnv = {
      ...validLiveEnv,
      OPC_MODEL_BASE_URL: `http://127.0.0.1:${upPort}/v1`,
    };
    const validSha = `sha256:${'d'.repeat(64)}`;

    try {
      // (a) Prior client disconnect increments paidReceiptConfirmedAborts >= 1, then onCancelTriggered fires with 0 in-flight -> cancel === 'unknown'
      const outcomePriorDisconnect = await runLiveCodexProbe(
        {
          listenHost: '127.0.0.1',
          dockerRunner: createIsolationPassingDockerMock(validSha),
          containerRunner: async (req) => {
            if (req.subProbeId === 'subprobe-1-core-lifecycle') {
              await writeFile(join(req.workspaceDir, 'probe-artifact.txt'), 'OPC_PROBE_OK_v1\n', 'utf8');
              await writeFile(join(req.workspaceDir, '.opc-last-msg.txt'), 'DONE\n', 'utf8');
              return {
                exitCode: 0,
                stdout: [
                  JSON.stringify({ type: 'thread.started', thread_id: 'thr_f010_a' }),
                  JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 100, output_tokens: 10 } }),
                ].join('\n'),
                stderr: '',
                durationMs: 10,
                observedRunningState: true,
                cancelled: false,
                terminationReason: 'exited',
                statusInspectErrors: 0,
                sawActiveOperationBeforeCancel: false,
                positiveDeathConfirmed: true,
              };
            }
            if (req.subProbeId === 'subprobe-2-checkpoint-resume') {
              return {
                exitCode: 1,
                stdout: '',
                stderr: 'no rollout found for thread id thr_f010_a',
                durationMs: 5,
                observedRunningState: true,
                cancelled: false,
                terminationReason: 'exited',
                statusInspectErrors: 0,
                sawActiveOperationBeforeCancel: false,
                positiveDeathConfirmed: true,
              };
            }

            // SP-3: send paid request, read terminal SSE frame, disconnect client BEFORE onCancelTriggered
            await new Promise<void>((resolveReq, rejectReq) => {
              const clientReq = httpRequest(
                {
                  hostname: '127.0.0.1',
                  port: req.hostProxyPort,
                  path: '/v1/responses',
                  method: 'POST',
                  headers: {
                    Authorization: `Bearer ${req.sentinelToken}`,
                    'Content-Type': 'application/json',
                  },
                },
                (clientRes) => {
                  let sawCompleted = false;
                  clientRes.on('data', (chunk: Buffer) => {
                    if (!sawCompleted && chunk.toString('utf8').includes('response.completed')) {
                      sawCompleted = true;
                      clientReq.destroy();
                      clientRes.destroy();
                      resolveReq();
                    }
                  });
                  clientRes.on('error', () => undefined);
                },
              );
              clientReq.on('error', (err) => {
                if (!clientReq.destroyed) {
                  rejectReq(err);
                }
              });
              clientReq.end(JSON.stringify({ model: 'codex/gpt-6.2-sol', input: 'prior-disconnect' }));
            });

            // Wait briefly for proxy handler cleanup so 0 requests are in flight when cancel fires
            await new Promise((r) => setTimeout(r, 80));
            req.onCancelTriggered?.();

            return {
              exitCode: null,
              stdout: '',
              stderr: '',
              durationMs: 15,
              observedRunningState: true,
              cancelled: true,
              terminationReason: 'cancelled_by_trigger',
              statusInspectErrors: 0,
              sawActiveOperationBeforeCancel: true,
              positiveDeathConfirmed: true,
              cancelTimeToDeathMs: 5,
              cancelPositiveDeathConfirmed: true,
            };
          },
        },
        loopbackEnv,
      );

      const sp3LedgerA = outcomePriorDisconnect.evidence?.subProbes.find(
        (s) => s.subProbeId === 'subprobe-3-cancel',
      );
      expect(sp3LedgerA?.paidReceiptConfirmedAborts).toBeGreaterThanOrEqual(1);
      expect(sp3LedgerA?.cancelTriggeredPaidReceiptAborts).toBe(0);
      expect(sp3LedgerA?.billingUnresolved).toBe(false);
      expect(outcomePriorDisconnect.lifecycle?.cancel).toBe('unknown');

      // (b) onCancelTriggered itself aborts an in-flight paid request whose terminal SSE frame arrived -> cancel === 'supported'
      const outcomeCancelTriggered = await runLiveCodexProbe(
        {
          listenHost: '127.0.0.1',
          dockerRunner: createIsolationPassingDockerMock(validSha),
          containerRunner: async (req) => {
            if (req.subProbeId === 'subprobe-1-core-lifecycle') {
              return {
                exitCode: 0,
                stdout: JSON.stringify({ type: 'turn.completed' }),
                stderr: '',
                durationMs: 5,
                observedRunningState: true,
                cancelled: false,
                terminationReason: 'exited',
                statusInspectErrors: 0,
                sawActiveOperationBeforeCancel: false,
                positiveDeathConfirmed: true,
              };
            }

            const res = await fetch(`http://127.0.0.1:${req.hostProxyPort}/v1/responses`, {
              method: 'POST',
              headers: {
                Authorization: `Bearer ${req.sentinelToken}`,
                'Content-Type': 'application/json',
              },
              body: JSON.stringify({ model: 'codex/gpt-6.2-sol', input: 'cancel-in-flight' }),
            });
            const reader = res.body!.getReader();
            const firstChunk = await reader.read();
            expect(new TextDecoder().decode(firstChunk.value)).toContain('response.completed');
            req.onCancelTriggered?.();
            while (!(await reader.read().catch(() => ({ done: true }))).done) {
              // drain until proxy terminates downstream
            }

            return {
              exitCode: null,
              stdout: '',
              stderr: '',
              durationMs: 15,
              observedRunningState: true,
              cancelled: true,
              terminationReason: 'cancelled_by_trigger',
              statusInspectErrors: 0,
              sawActiveOperationBeforeCancel: true,
              positiveDeathConfirmed: true,
              cancelTimeToDeathMs: 5,
              cancelPositiveDeathConfirmed: true,
            };
          },
        },
        loopbackEnv,
      );

      const sp3LedgerB = outcomeCancelTriggered.evidence?.subProbes.find(
        (s) => s.subProbeId === 'subprobe-3-cancel',
      );
      expect(sp3LedgerB?.cancelTriggeredPaidReceiptAborts).toBeGreaterThanOrEqual(1);
      expect(sp3LedgerB?.paidReceiptConfirmedAborts).toBeGreaterThanOrEqual(1);
      expect(sp3LedgerB?.billingUnresolved).toBe(false);
      expect(outcomeCancelTriggered.lifecycle?.cancel).toBe('supported');
    } finally {
      for (const r of openUpstreamResponses) {
        r.destroy();
      }
      upstreamServer.closeAllConnections?.();
      await new Promise<void>((r) => upstreamServer.close(() => r()));
    }
  });

  it('Round 2 F-011: detects dangling symlinks and fails inconclusive EACCES marker checks while certifying inspectable ENOENT workspaces', async () => {
    const tempRoot = await mkdtemp(join(tmpdir(), 'opc-r2-f011-'));
    try {
      // Unit checks on inspectPostCancelMarker + deriveCancelOutcome
      const danglingWs = join(tempRoot, 'dangling-ws');
      await mkdir(danglingWs, { recursive: true });
      const danglingLinkPath = join(danglingWs, 'post-cancel-leak.txt');
      try {
        await symlink(join(tempRoot, 'missing-target.txt'), danglingLinkPath);
      } catch {
        await symlink(join(tempRoot, 'missing-target-dir'), danglingLinkPath, 'junction');
      }
      expect(existsSync(danglingLinkPath)).toBe(false);
      const danglingCheck = await inspectPostCancelMarker({ workspaceDir: danglingWs });
      expect(danglingCheck.postCancelLeakExists).toBe(true);
      expect(danglingCheck.postCancelLeakVerified).toBe(true);

      const eaccesErr = Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' });
      const eaccesLstatCheck = await inspectPostCancelMarker({
        workspaceDir: danglingWs,
        lstatFn: async () => {
          throw eaccesErr;
        },
      });
      expect(eaccesLstatCheck.postCancelLeakExists).toBeUndefined();
      expect(eaccesLstatCheck.postCancelLeakVerified).toBe(false);
      expect(eaccesLstatCheck.detail).toContain('EACCES');

      const eaccesReaddirCheck = await inspectPostCancelMarker({
        workspaceDir: danglingWs,
        readdirFn: async () => {
          throw eaccesErr;
        },
        lstatFn: async (targetPath) => {
          if (targetPath === danglingWs) {
            return { isDirectory: () => true, isSymbolicLink: () => false, isFile: () => false };
          }
          throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
        },
      });
      expect(eaccesReaddirCheck.postCancelLeakExists).toBeUndefined();
      expect(eaccesReaddirCheck.postCancelLeakVerified).toBe(false);
      expect(eaccesReaddirCheck.detail).toContain('EACCES');

      const cleanWs = join(tempRoot, 'clean-ws');
      await mkdir(cleanWs, { recursive: true });
      const cleanCheck = await inspectPostCancelMarker({ workspaceDir: cleanWs });
      expect(cleanCheck.postCancelLeakExists).toBe(false);
      expect(cleanCheck.postCancelLeakVerified).toBe(true);

      expect(
        deriveCancelOutcome({
          sp3Result: {
            terminationReason: 'cancelled_by_trigger',
            sawActiveOperationBeforeCancel: true,
            positiveDeathConfirmed: true,
          },
          postCancelLeakExists: false,
          postCancelLeakVerified: false,
          cancelUnresolvedInFlightSpend: false,
          proxyInFlightAborted: 1,
        }).cancelZeroPostCancelWrites,
      ).toBe(false);
    } finally {
      await rm(tempRoot, { recursive: true, force: true });
    }

    // End-to-end runLiveCodexProbe SP-3 marker verification with real loopback proxy
    const openUpstreamResponses = new Set<import('node:http').ServerResponse>();
    const upstreamServer = createServer((_req, res) => {
      openUpstreamResponses.add(res);
      res.on('close', () => openUpstreamResponses.delete(res));
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(
        `event: response.completed\ndata: ${JSON.stringify({
          type: 'response.completed',
          response: {
            id: 'resp_r2_f011',
            status: 'completed',
            usage: { input_tokens: 100, output_tokens: 10 },
          },
        })}\n\n`,
      );
    });
    await new Promise<void>((r) => upstreamServer.listen(0, '127.0.0.1', () => r()));
    const upAddr = upstreamServer.address();
    const upPort = typeof upAddr === 'object' && upAddr ? upAddr.port : 0;
    const loopbackEnv = {
      ...validLiveEnv,
      OPC_MODEL_BASE_URL: `http://127.0.0.1:${upPort}/v1`,
    };
    const validSha = `sha256:${'1'.repeat(64)}`;

    const makeProbeContainerRunner = (
      onSp3BeforeReturn?: (wsDir: string) => Promise<void>,
    ) => {
      return async (req: HardenedCodexContainerRunRequest): Promise<SpawnedCodexResult> => {
        if (req.subProbeId === 'subprobe-1-core-lifecycle') {
          return {
            exitCode: 0,
            stdout: JSON.stringify({ type: 'turn.completed' }),
            stderr: '',
            durationMs: 5,
            observedRunningState: true,
            cancelled: false,
            terminationReason: 'exited',
            statusInspectErrors: 0,
            sawActiveOperationBeforeCancel: false,
            positiveDeathConfirmed: true,
          };
        }

        const res = await fetch(`http://127.0.0.1:${req.hostProxyPort}/v1/responses`, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${req.sentinelToken}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ model: 'codex/gpt-6.2-sol', input: 'f011-cancel' }),
        });
        const reader = res.body!.getReader();
        await reader.read();
        req.onCancelTriggered?.();
        while (!(await reader.read().catch(() => ({ done: true }))).done) {
          // drain
        }
        if (onSp3BeforeReturn) {
          await onSp3BeforeReturn(req.workspaceDir);
        }
        return {
          exitCode: null,
          stdout: '',
          stderr: '',
          durationMs: 10,
          observedRunningState: true,
          cancelled: true,
          terminationReason: 'cancelled_by_trigger',
          statusInspectErrors: 0,
          sawActiveOperationBeforeCancel: true,
          positiveDeathConfirmed: true,
          cancelTimeToDeathMs: 5,
          cancelPositiveDeathConfirmed: true,
        };
      };
    };

    try {
      // (a) Dangling symlink at post-cancel-leak.txt -> detected as leak -> cancel === 'unsupported' (!== 'supported')
      const danglingOutcome = await runLiveCodexProbe(
        {
          listenHost: '127.0.0.1',
          dockerRunner: createIsolationPassingDockerMock(validSha),
          containerRunner: makeProbeContainerRunner(async (wsDir) => {
            const linkPath = join(wsDir, 'post-cancel-leak.txt');
            try {
              await symlink(join(wsDir, 'nonexistent-file'), linkPath);
            } catch {
              await symlink(join(wsDir, 'nonexistent-dir'), linkPath, 'junction');
            }
          }),
        },
        loopbackEnv,
      );
      expect(danglingOutcome.lifecycle?.cancel).toBe('unsupported');
      expect(danglingOutcome.lifecycle?.cancel).not.toBe('supported');
      const danglingRow = danglingOutcome.evidence?.capabilitiesDetail.find(
        (c) => c.capability === 'cancel',
      );
      expect(danglingRow?.detail).toContain('postCancelLeakExists=true');

      // (b) EACCES error on lstat / readdir for sp3Workspace -> cancel === 'unknown' with explicit diagnostic
      const eaccesOutcome = await runLiveCodexProbe(
        {
          listenHost: '127.0.0.1',
          dockerRunner: createIsolationPassingDockerMock(validSha),
          containerRunner: makeProbeContainerRunner(),
          lstatFn: async () => {
            throw Object.assign(new Error('EACCES: permission denied, lstat'), { code: 'EACCES' });
          },
        },
        loopbackEnv,
      );
      expect(eaccesOutcome.lifecycle?.cancel).toBe('unknown');
      const eaccesRow = eaccesOutcome.evidence?.capabilitiesDetail.find(
        (c) => c.capability === 'cancel',
      );
      expect(eaccesRow?.detail).toContain('postCancelLeakVerified=false');
      expect(eaccesRow?.detail).toContain('EACCES');

      const eaccesReaddirOutcome = await runLiveCodexProbe(
        {
          listenHost: '127.0.0.1',
          dockerRunner: createIsolationPassingDockerMock(validSha),
          containerRunner: makeProbeContainerRunner(),
          readdirFn: async () => {
            throw Object.assign(new Error('EACCES: permission denied, readdir'), { code: 'EACCES' });
          },
        },
        loopbackEnv,
      );
      expect(eaccesReaddirOutcome.lifecycle?.cancel).toBe('unknown');
      const eaccesReaddirRow = eaccesReaddirOutcome.evidence?.capabilitiesDetail.find(
        (c) => c.capability === 'cancel',
      );
      expect(eaccesReaddirRow?.detail).toContain('postCancelLeakVerified=false');
      expect(eaccesReaddirRow?.detail).toContain('EACCES');

      // (c) Clean inspectable workspace + ENOENT marker -> cancel === 'supported'
      const cleanOutcome = await runLiveCodexProbe(
        {
          listenHost: '127.0.0.1',
          dockerRunner: createIsolationPassingDockerMock(validSha),
          containerRunner: makeProbeContainerRunner(),
        },
        loopbackEnv,
      );
      expect(cleanOutcome.lifecycle?.cancel).toBe('supported');
      const cleanRow = cleanOutcome.evidence?.capabilitiesDetail.find(
        (c) => c.capability === 'cancel',
      );
      expect(cleanRow?.detail).toContain('postCancelLeakExists=false');
      expect(cleanRow?.detail).toContain('postCancelLeakVerified=true');
    } finally {
      for (const r of openUpstreamResponses) {
        r.destroy();
      }
      upstreamServer.closeAllConnections?.();
      await new Promise<void>((r) => upstreamServer.close(() => r()));
    }
  });
});
