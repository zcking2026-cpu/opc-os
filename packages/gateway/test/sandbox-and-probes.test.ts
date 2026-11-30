import { afterEach, describe, expect, it, vi } from 'vitest';
import { OpcError } from '@opc/shared';
import {
  DockerSandboxRunner,
  formatPhase0ProbeReportMarkdown,
  runModelProbe,
  type Phase0ProbeReport,
} from '../src/index.js';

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
});

describe('runModelProbe offline safety guard', () => {
  const originalAllow = process.env.OPC_PROBE_ALLOW_LIVE_MODEL;
  const originalOpcKey = process.env.OPC_OPENAI_API_KEY;
  const originalOpenAiKey = process.env.OPENAI_API_KEY;

  afterEach(() => {
    if (originalAllow === undefined) {
      delete process.env.OPC_PROBE_ALLOW_LIVE_MODEL;
    } else {
      process.env.OPC_PROBE_ALLOW_LIVE_MODEL = originalAllow;
    }
    if (originalOpcKey === undefined) {
      delete process.env.OPC_OPENAI_API_KEY;
    } else {
      process.env.OPC_OPENAI_API_KEY = originalOpcKey;
    }
    if (originalOpenAiKey === undefined) {
      delete process.env.OPENAI_API_KEY;
    } else {
      process.env.OPENAI_API_KEY = originalOpenAiKey;
    }
    vi.restoreAllMocks();
  });

  it('returns SKIPPED_NO_LIVE_AUTH with zero fetch calls when OPC_PROBE_ALLOW_LIVE_MODEL is not 1', async () => {
    process.env.OPC_PROBE_ALLOW_LIVE_MODEL = '0';
    process.env.OPC_OPENAI_API_KEY = 'sk-canary-never-sent';
    const fetchSpy = vi.spyOn(globalThis, 'fetch');

    const result = await runModelProbe({ allowLivePaidModel: true });

    expect(result.status).toBe('SKIPPED_NO_LIVE_AUTH');
    expect(result.allowLiveFlagSet).toBe(false);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('returns SKIPPED_NO_LIVE_AUTH when OPC_PROBE_ALLOW_LIVE_MODEL=1 but credentials are empty', async () => {
    process.env.OPC_PROBE_ALLOW_LIVE_MODEL = '1';
    delete process.env.OPC_OPENAI_API_KEY;
    delete process.env.OPENAI_API_KEY;
    const fetchSpy = vi.spyOn(globalThis, 'fetch');

    const result = await runModelProbe();

    expect(result.status).toBe('SKIPPED_NO_LIVE_AUTH');
    expect(result.allowLiveFlagSet).toBe(true);
    expect(result.credentialsPresent).toBe(false);
    expect(fetchSpy).not.toHaveBeenCalled();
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
