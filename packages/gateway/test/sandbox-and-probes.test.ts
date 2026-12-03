import { EventEmitter } from 'node:events';
import { writeFileSync } from 'node:fs';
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
  DockerSandboxRunner,
  formatPhase0ProbeReportMarkdown,
  runCodingCliProbe,
  runModelProbe,
  type Phase0ProbeReport,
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
