import { EventEmitter } from 'node:events';
import { readFileSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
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

import { DockerSandboxRunner } from '../src/index.js';

function extractMountHostDir(dockerArgs: readonly string[], containerSuffix: string): string {
  for (let i = 0; i < dockerArgs.length - 1; i += 1) {
    if (dockerArgs[i] === '-v') {
      const mountSpec = dockerArgs[i + 1];
      if (mountSpec && mountSpec.endsWith(containerSuffix)) {
        return mountSpec.slice(0, -containerSuffix.length);
      }
    }
  }
  throw new Error(`Could not find ${containerSuffix} mount in docker args`);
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

describe('DockerSandboxRunner media I/O & positive container-death confirmation', () => {
  const tempDirs: string[] = [];

  async function makeTempDir(prefix: string): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  beforeEach(() => {
    childProcessMocks.spawn.mockReset();
    childProcessMocks.execFileCustom.mockReset();
  });

  afterEach(async () => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!;
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('throws UNKNOWN_EXTERNAL_EFFECT and suppresses /output and onBinaryOutput when docker ps fails', async () => {
    childProcessMocks.spawn.mockImplementation((_bin: string, args: string[]) => {
      const outputDir = extractMountHostDir(args, ':/output:rw');
      writeFileSync(join(outputDir, 'out.bin'), Buffer.from([1, 2, 3, 4]));
      writeFileSync(join(outputDir, 'summary.txt'), 'done', 'utf8');

      const child = createFakeChildProcess();
      queueMicrotask(() => child.emit('close', 0));
      return child;
    });

    childProcessMocks.execFileCustom.mockImplementation(async (_bin: string, args: string[]) => {
      if (args[0] === 'ps') {
        throw new Error('Cannot connect to the Docker daemon');
      }
      return { stdout: '', stderr: '' };
    });

    const onBinaryOutput = vi.fn(async () => undefined);
    const runner = new DockerSandboxRunner();

    await expect(
      runner.run({
        runId: 'ps-error-death-check',
        networkMode: 'none',
        timeoutMs: 5_000,
        outputFilePaths: ['summary.txt'],
        binaryOutputFilePaths: ['out.bin'],
        onBinaryOutput,
        command: ['python3', '-c', 'print("hi")'],
      }),
    ).rejects.toMatchObject({
      name: 'OpcError',
      code: 'UNKNOWN_EXTERNAL_EFFECT',
    });

    expect(onBinaryOutput).not.toHaveBeenCalled();
  });

  it('throws UNKNOWN_EXTERNAL_EFFECT and suppresses onBinaryOutput when container persists through retries', async () => {
    childProcessMocks.spawn.mockImplementation((_bin: string, args: string[]) => {
      const outputDir = extractMountHostDir(args, ':/output:rw');
      writeFileSync(join(outputDir, 'clip.mp4'), Buffer.from([9, 8, 7]));

      const child = createFakeChildProcess();
      queueMicrotask(() => child.emit('close', 0));
      return child;
    });

    childProcessMocks.execFileCustom.mockImplementation(async (_bin: string, args: string[]) => {
      if (args[0] === 'ps') {
        return { stdout: 'deadbeef1234\n', stderr: '' };
      }
      return { stdout: '', stderr: '' };
    });

    const onBinaryOutput = vi.fn(async () => undefined);
    const runner = new DockerSandboxRunner();

    await expect(
      runner.run({
        runId: 'ps-stuck-container',
        networkMode: 'none',
        timeoutMs: 5_000,
        binaryOutputFilePaths: ['clip.mp4'],
        onBinaryOutput,
        command: ['python3', '-c', 'print("hi")'],
      }),
    ).rejects.toMatchObject({
      name: 'OpcError',
      code: 'UNKNOWN_EXTERNAL_EFFECT',
    });

    expect(onBinaryOutput).not.toHaveBeenCalled();
  }, 10_000);

  it('validates tmpfsSizeMb bounds and passes configured tmpfs size to docker args', async () => {
    const runner = new DockerSandboxRunner();

    for (const invalidSize of [0, 15, 513, 64.5, -10]) {
      await expect(
        runner.run({
          runId: 'bad-tmpfs',
          networkMode: 'none',
          timeoutMs: 1_000,
          tmpfsSizeMb: invalidSize,
          command: ['echo', 'hi'],
        }),
      ).rejects.toMatchObject({ name: 'OpcError', code: 'VALIDATION_ERROR' });
    }

    let capturedArgs: string[] = [];
    childProcessMocks.spawn.mockImplementation((_bin: string, args: string[]) => {
      capturedArgs = args;
      const child = createFakeChildProcess();
      queueMicrotask(() => child.emit('close', 0));
      return child;
    });
    childProcessMocks.execFileCustom.mockResolvedValue({ stdout: '', stderr: '' });

    await runner.run({
      runId: 'good-tmpfs',
      networkMode: 'none',
      timeoutMs: 5_000,
      tmpfsSizeMb: 256,
      command: ['echo', 'hi'],
    });

    const tmpfsIdx = capturedArgs.indexOf('--tmpfs');
    expect(tmpfsIdx).toBeGreaterThan(-1);
    expect(capturedArgs[tmpfsIdx + 1]).toBe('/tmp:rw,noexec,nosuid,size=256m');
  });

  it('validates inputHostFiles (symlinks, duplicates, size cap) and copies valid host files + streams binary outputs', async () => {
    const dir = await makeTempDir('opc-sbx-host-');
    const hostMedia = join(dir, 'source.bin');
    const payload = Buffer.from('verified-media-input-bytes');
    await writeFile(hostMedia, payload);

    const runner = new DockerSandboxRunner();

    // Reject duplicate relPath between inputFiles and inputHostFiles
    await expect(
      runner.run({
        runId: 'dup-input-path',
        networkMode: 'none',
        timeoutMs: 1_000,
        inputFiles: { 'media/clip.bin': 'inline' },
        inputHostFiles: { 'media/clip.bin': hostMedia },
        command: ['echo', 'hi'],
      }),
    ).rejects.toMatchObject({ name: 'OpcError', code: 'VALIDATION_ERROR' });

    // Reject exceeding maxStagedInputBytes
    await expect(
      runner.run({
        runId: 'oversized-host-input',
        networkMode: 'none',
        timeoutMs: 1_000,
        inputHostFiles: { 'media/clip.bin': hostMedia },
        maxStagedInputBytes: payload.byteLength - 1,
        command: ['echo', 'hi'],
      }),
    ).rejects.toMatchObject({ name: 'OpcError', code: 'VALIDATION_ERROR' });

    // Reject symlink host source file (skip only if OS forbids symlink creation)
    const linkPath = join(dir, 'link.bin');
    let symlinkCreated = false;
    try {
      await symlink(hostMedia, linkPath, 'file');
      symlinkCreated = true;
    } catch {
      symlinkCreated = false;
    }
    if (symlinkCreated) {
      await expect(
        runner.run({
          runId: 'symlink-host-input',
          networkMode: 'none',
          timeoutMs: 1_000,
          inputHostFiles: { 'media/clip.bin': linkPath },
          command: ['echo', 'hi'],
        }),
      ).rejects.toMatchObject({ name: 'OpcError', code: 'VALIDATION_ERROR' });
    }

    // Reject directory passed as inputHostFiles
    await expect(
      runner.run({
        runId: 'dir-host-input',
        networkMode: 'none',
        timeoutMs: 1_000,
        inputHostFiles: { 'media/clip.bin': dir },
        command: ['echo', 'hi'],
      }),
    ).rejects.toMatchObject({ name: 'OpcError', code: 'VALIDATION_ERROR' });

    // Happy path: copies inputHostFiles and invokes onBinaryOutput after positive container death
    let stagedBytesReadInContainer: Buffer | undefined;
    const outputBinaryPayload = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a]);
    childProcessMocks.spawn.mockImplementation((_bin: string, args: string[]) => {
      const inputDir = extractMountHostDir(args, ':/input:ro');
      const outputDir = extractMountHostDir(args, ':/output:rw');
      stagedBytesReadInContainer = readFileSync(join(inputDir, 'media', 'source.bin'));
      writeFileSync(join(outputDir, 'thumb.png'), outputBinaryPayload);

      const child = createFakeChildProcess();
      queueMicrotask(() => child.emit('close', 0));
      return child;
    });
    childProcessMocks.execFileCustom.mockResolvedValue({ stdout: '', stderr: '' });

    const observedOutputs: { relPath: string; bytes: Buffer; byteLength: number }[] = [];
    const result = await runner.run({
      runId: 'valid-host-io',
      networkMode: 'none',
      timeoutMs: 5_000,
      inputHostFiles: { 'media/source.bin': hostMedia },
      binaryOutputFilePaths: ['thumb.png'],
      onBinaryOutput: async (relPath, verifiedHostPath, byteLength) => {
        observedOutputs.push({
          relPath,
          bytes: readFileSync(verifiedHostPath),
          byteLength,
        });
      },
      command: ['ffmpeg', '-i', '/input/media/source.bin', '/output/thumb.png'],
    });

    expect(result.exitCode).toBe(0);
    expect(stagedBytesReadInContainer?.equals(payload)).toBe(true);
    expect(observedOutputs).toHaveLength(1);
    expect(observedOutputs[0]!.relPath).toBe('thumb.png');
    expect(observedOutputs[0]!.byteLength).toBe(outputBinaryPayload.byteLength);
    expect(observedOutputs[0]!.bytes.equals(outputBinaryPayload)).toBe(true);
  });

  it('enforces output directory storage ceiling and blocks onBinaryOutput on overflow', async () => {
    childProcessMocks.spawn.mockImplementation((_bin: string, args: string[]) => {
      const outputDir = extractMountHostDir(args, ':/output:rw');
      writeFileSync(join(outputDir, 'huge.bin'), Buffer.alloc(1024, 0xff));

      const child = createFakeChildProcess();
      queueMicrotask(() => child.emit('close', 0));
      return child;
    });
    childProcessMocks.execFileCustom.mockResolvedValue({ stdout: '', stderr: '' });

    const onBinaryOutput = vi.fn(async () => undefined);
    const runner = new DockerSandboxRunner();

    await expect(
      runner.run({
        runId: 'output-ceiling-exceeded',
        networkMode: 'none',
        timeoutMs: 5_000,
        binaryOutputFilePaths: ['huge.bin'],
        maxTotalOutputBytes: 512,
        onBinaryOutput,
        command: ['python3', '-c', 'pass'],
      }),
    ).rejects.toMatchObject({
      name: 'OpcError',
      code: 'VALIDATION_ERROR',
      message: 'Sandbox output directory exceeded storage ceiling',
    });

    expect(onBinaryOutput).not.toHaveBeenCalled();
  });
});
