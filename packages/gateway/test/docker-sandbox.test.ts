import { EventEmitter } from 'node:events';
import { existsSync, lstatSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { OpcError } from '@opc/shared';

const childProcessMocks = vi.hoisted(() => ({
  spawn: vi.fn(),
  execFileCustom: vi.fn(),
}));

const fsPromisesHooks = vi.hoisted(() => ({
  readdirOverride: null as ((path: unknown, ...rest: unknown[]) => Promise<unknown>) | null,
  lstatOverride: null as ((path: unknown, ...rest: unknown[]) => Promise<unknown>) | null,
  onChmod: null as ((path: string, mode: number) => void) | null,
  chmodCalls: [] as Array<{ readonly path: string; readonly mode: number }>,
}));

vi.mock('node:fs/promises', async () => {
  const actual = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
  return {
    ...actual,
    readdir: (...args: Parameters<typeof actual.readdir>) => {
      if (fsPromisesHooks.readdirOverride !== null) {
        return fsPromisesHooks.readdirOverride(args[0], ...args.slice(1)) as ReturnType<
          typeof actual.readdir
        >;
      }
      return actual.readdir(...args);
    },
    lstat: (...args: Parameters<typeof actual.lstat>) => {
      if (fsPromisesHooks.lstatOverride !== null) {
        return fsPromisesHooks.lstatOverride(args[0], ...args.slice(1)) as ReturnType<
          typeof actual.lstat
        >;
      }
      return actual.lstat(...args);
    },
    chmod: (path: Parameters<typeof actual.chmod>[0], mode: Parameters<typeof actual.chmod>[1]) => {
      const pathStr = String(path);
      const modeNum = Number(mode);
      fsPromisesHooks.chmodCalls.push({ path: pathStr, mode: modeNum });
      fsPromisesHooks.onChmod?.(pathStr, modeNum);
      return actual.chmod(path, mode);
    },
  };
});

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

import { DockerSandboxRunner, resolveSandboxContainerUserSpec } from '../src/index.js';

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
    fsPromisesHooks.readdirOverride = null;
    fsPromisesHooks.lstatOverride = null;
    fsPromisesHooks.onChmod = null;
    fsPromisesHooks.chmodCalls.length = 0;
  });

  afterEach(async () => {
    fsPromisesHooks.readdirOverride = null;
    fsPromisesHooks.lstatOverride = null;
    fsPromisesHooks.onChmod = null;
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

  it('throws UNKNOWN_EXTERNAL_EFFECT and suppresses onBinaryOutput, chmod, and staging removal when container persists through retries', async () => {
    let stagingRootCaptured = '';
    childProcessMocks.spawn.mockImplementation((_bin: string, args: string[]) => {
      const outputDir = extractMountHostDir(args, ':/output:rw');
      stagingRootCaptured = dirname(outputDir);
      tempDirs.push(stagingRootCaptured);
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
    expect(fsPromisesHooks.chmodCalls).toEqual([]);
    expect(existsSync(stagingRootCaptured)).toBe(true);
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

  it('resolves numeric uid:gid for native Linux sandboxes and omits --user on non-Linux hosts', () => {
    expect(
      resolveSandboxContainerUserSpec({
        platform: 'linux',
        outputDirStat: { uid: 1001, gid: 127 },
      }),
    ).toBe('1001:127');

    // Preserves setgid directory ownership over process egid
    expect(
      resolveSandboxContainerUserSpec({
        platform: 'linux',
        outputDirStat: { uid: 1001, gid: 2002 },
        geteuid: () => 1001,
        getegid: () => 127,
      }),
    ).toBe('1001:2002');

    // Falls back to effective/real POSIX IDs when stat is omitted
    expect(
      resolveSandboxContainerUserSpec({
        platform: 'linux',
        geteuid: () => 1000,
        getegid: () => 1000,
      }),
    ).toBe('1000:1000');

    expect(
      resolveSandboxContainerUserSpec({
        platform: 'linux',
        outputDirStat: { uid: 0, gid: 0 },
      }),
    ).toBe('0:0');

    // Rejects invalid negative/non-integer IDs cleanly
    expect(
      resolveSandboxContainerUserSpec({
        platform: 'linux',
        outputDirStat: { uid: -1, gid: 127 },
        geteuid: () => Number.NaN,
        getegid: () => 127,
        getuid: () => -5,
        getgid: () => 127,
      }),
    ).toBeUndefined();

    // Non-Linux Docker Desktop hosts omit --user
    expect(
      resolveSandboxContainerUserSpec({
        platform: 'win32',
        outputDirStat: { uid: 0, gid: 0 },
      }),
    ).toBeUndefined();
    expect(
      resolveSandboxContainerUserSpec({
        platform: 'darwin',
        outputDirStat: { uid: 501, gid: 20 },
      }),
    ).toBeUndefined();
  });

  it('emits hardened docker security flags and exact output-owner --user / HOME=/tmp args', async () => {
    const capturedCalls: Array<{ readonly args: string[]; readonly expectedOwner: string }> = [];
    childProcessMocks.spawn.mockImplementation((_bin: string, args: string[]) => {
      const outputDir = extractMountHostDir(args, ':/output:rw');
      const outputStat = lstatSync(outputDir);
      capturedCalls.push({
        args: [...args],
        expectedOwner: `${outputStat.uid}:${outputStat.gid}`,
      });
      const child = createFakeChildProcess();
      queueMicrotask(() => child.emit('close', 0));
      return child;
    });
    childProcessMocks.execFileCustom.mockResolvedValue({ stdout: '', stderr: '' });

    const runner = new DockerSandboxRunner();
    await runner.run({
      runId: 'flags-default-home',
      networkMode: 'none',
      timeoutMs: 5_000,
      command: ['echo', 'hi'],
    });
    await runner.run({
      runId: 'flags-custom-home',
      networkMode: 'none',
      timeoutMs: 5_000,
      env: { HOME: '/tmp/custom-home' },
      command: ['echo', 'hi'],
    });

    expect(capturedCalls).toHaveLength(2);
    for (const { args } of capturedCalls) {
      expect(args).toContain('--network=none');
      expect(args).toContain('--read-only');
      expect(args).toContain('--cap-drop=ALL');
      expect(args).toContain('--security-opt=no-new-privileges');
    }

    const [defaultCall, customHomeCall] = capturedCalls;
    expect(defaultCall!.args).toContain('HOME=/tmp');
    expect(customHomeCall!.args).not.toContain('HOME=/tmp');
    expect(customHomeCall!.args).toContain('HOME=/tmp/custom-home');

    if (process.platform === 'linux') {
      for (const call of [defaultCall!, customHomeCall!]) {
        const userIdx = call.args.indexOf('--user');
        expect(userIdx).toBeGreaterThan(-1);
        expect(call.args[userIdx + 1]).toBe(call.expectedOwner);
      }
    } else {
      expect(defaultCall!.args).not.toContain('--user');
      expect(customHomeCall!.args).not.toContain('--user');

      // Exercise the Linux dockerArgs wiring deterministically even on non-Linux dev hosts
      const originalPlatformDescriptor = Object.getOwnPropertyDescriptor(process, 'platform');
      try {
        Object.defineProperty(process, 'platform', {
          value: 'linux',
          configurable: true,
        });
        capturedCalls.length = 0;
        await runner.run({
          runId: 'flags-simulated-linux-default',
          networkMode: 'none',
          timeoutMs: 5_000,
          command: ['echo', 'hi'],
        });
        await runner.run({
          runId: 'flags-simulated-linux-custom-home',
          networkMode: 'none',
          timeoutMs: 5_000,
          env: { HOME: '/tmp/custom-home' },
          command: ['echo', 'hi'],
        });
        expect(capturedCalls).toHaveLength(2);
        const [linuxDefaultCall, linuxCustomHomeCall] = capturedCalls;
        for (const call of [linuxDefaultCall!, linuxCustomHomeCall!]) {
          const userIdx = call.args.indexOf('--user');
          expect(userIdx).toBeGreaterThan(-1);
          expect(call.args[userIdx + 1]).toBe(call.expectedOwner);
          expect(call.args).toContain('--cap-drop=ALL');
          expect(call.args).toContain('--security-opt=no-new-privileges');
        }
        expect(linuxDefaultCall!.args).toContain('HOME=/tmp');
        expect(linuxCustomHomeCall!.args).not.toContain('HOME=/tmp');
        expect(linuxCustomHomeCall!.args).toContain('HOME=/tmp/custom-home');
      } finally {
        if (originalPlatformDescriptor) {
          Object.defineProperty(process, 'platform', originalPlatformDescriptor);
        }
      }
    }
  });

  it('fails closed when live output-quota watchdog hits EACCES, confirms container death first, restores locked dir mode via chmod, and never chmods outside dir symlinks', async () => {
    const events: string[] = [];
    let stagingRootCaptured = '';
    let lockedSubdirCaptured = '';
    let dirSymlinkInsideOutput = '';

    const outsideDir = await makeTempDir('opc-sbx-outside-');
    const outsideTarget = join(outsideDir, 'target.txt');
    await writeFile(outsideTarget, 'untouched', 'utf8');
    const outsideDirModeBefore = lstatSync(outsideDir).mode;

    const actualFs = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
    let lockedDirUnlocked = false;

    fsPromisesHooks.lstatOverride = async (targetPath: unknown, ...rest: unknown[]) => {
      const st = await (actualFs.lstat as (...a: unknown[]) => Promise<import('node:fs').Stats>)(
        targetPath,
        ...rest,
      );
      if (
        !lockedDirUnlocked &&
        lockedSubdirCaptured.length > 0 &&
        String(targetPath) === lockedSubdirCaptured
      ) {
        return Object.assign(Object.create(Object.getPrototypeOf(st) as object), st, {
          mode: st.mode & ~0o777,
        });
      }
      return st;
    };

    fsPromisesHooks.onChmod = (targetPath: string, mode: number) => {
      events.push(`chmod:${targetPath}:${mode.toString(8)}`);
      if (targetPath === lockedSubdirCaptured && (mode & 0o700) === 0o700) {
        lockedDirUnlocked = true;
      }
    };

    fsPromisesHooks.readdirOverride = async (targetPath: unknown, ...rest: unknown[]) => {
      const targetStr = String(targetPath);
      if (
        !lockedDirUnlocked &&
        lockedSubdirCaptured.length > 0 &&
        targetStr === lockedSubdirCaptured
      ) {
        throw Object.assign(new Error(`EACCES: permission denied, scandir '${targetStr}'`), {
          code: 'EACCES',
        });
      }
      return await (actualFs.readdir as (...a: unknown[]) => Promise<unknown>)(targetPath, ...rest);
    };

    childProcessMocks.spawn.mockImplementation((_bin: string, args: string[]) => {
      const outputDir = extractMountHostDir(args, ':/output:rw');
      stagingRootCaptured = dirname(outputDir);
      lockedSubdirCaptured = join(outputDir, 'locked');
      mkdirSync(lockedSubdirCaptured, { recursive: true });
      writeFileSync(join(lockedSubdirCaptured, 'hidden.bin'), Buffer.alloc(128, 0xaa));
      writeFileSync(join(outputDir, 'clip.bin'), Buffer.from([1, 2, 3, 4]));

      // Create a directory symlink pointing outside /output ('junction' works unprivileged on Windows, 'dir' on POSIX)
      dirSymlinkInsideOutput = join(outputDir, 'outside-dir-link');
      symlinkSync(
        outsideDir,
        dirSymlinkInsideOutput,
        process.platform === 'win32' ? 'junction' : 'dir',
      );

      const child = createFakeChildProcess();
      child.kill.mockImplementation((sig: string) => {
        events.push(`kill:${sig}`);
        queueMicrotask(() => child.emit('close', null));
      });
      return child;
    });

    childProcessMocks.execFileCustom.mockImplementation(async (_bin: string, args: string[]) => {
      if (args[0] === 'rm') {
        events.push('rm');
        return { stdout: '', stderr: '' };
      }
      if (args[0] === 'ps') {
        events.push('ps');
        return { stdout: '', stderr: '' };
      }
      return { stdout: '', stderr: '' };
    });

    const onBinaryOutput = vi.fn(async () => undefined);
    const runner = new DockerSandboxRunner();

    await expect(
      runner.run({
        runId: 'watchdog-eacces-fail-closed',
        networkMode: 'none',
        timeoutMs: 8_000,
        binaryOutputFilePaths: ['clip.bin'],
        maxTotalOutputBytes: 1024 * 1024,
        onBinaryOutput,
        command: ['python3', '-c', 'import time; time.sleep(10)'],
      }),
    ).rejects.toMatchObject({
      name: 'OpcError',
      code: 'VALIDATION_ERROR',
      message: 'Sandbox output directory became unreadable during quota inspection',
    });

    expect(onBinaryOutput).not.toHaveBeenCalled();
    expect(lockedDirUnlocked).toBe(true);
    expect(events).toContain('rm');
    expect(events).toContain('ps');
    const lastPsIdx = events.lastIndexOf('ps');
    const lockedChmodIdx = events.findIndex((e) => e.startsWith(`chmod:${lockedSubdirCaptured}:`));
    expect(lockedChmodIdx).toBeGreaterThan(lastPsIdx);
    expect(existsSync(stagingRootCaptured)).toBe(false);
    expect(lstatSync(outsideDir).mode).toBe(outsideDirModeBefore);
    expect(readFileSync(outsideTarget, 'utf8')).toBe('untouched');
    // Cleanup must never invoke chmod against any symlink path or external symlink target
    for (const call of fsPromisesHooks.chmodCalls) {
      expect(call.path).not.toBe(dirSymlinkInsideOutput);
      expect(call.path).not.toBe(outsideDir);
      expect(call.path).not.toBe(outsideTarget);
    }
  }, 10_000);

  it('fails closed on final quota scan EACCES even if the container exits before the live watchdog fires', async () => {
    let lockedSubdirCaptured = '';
    const actualFs = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
    let denyFinalScan = true;

    fsPromisesHooks.readdirOverride = async (targetPath: unknown, ...rest: unknown[]) => {
      const targetStr = String(targetPath);
      if (denyFinalScan && lockedSubdirCaptured.length > 0 && targetStr === lockedSubdirCaptured) {
        // Flip after denying the final quota scan so post-death cleanup can finish removing stagingRoot
        denyFinalScan = false;
        throw Object.assign(new Error(`EACCES: permission denied, scandir '${targetStr}'`), {
          code: 'EACCES',
        });
      }
      return await (actualFs.readdir as (...a: unknown[]) => Promise<unknown>)(targetPath, ...rest);
    };

    childProcessMocks.spawn.mockImplementation((_bin: string, args: string[]) => {
      const outputDir = extractMountHostDir(args, ':/output:rw');
      lockedSubdirCaptured = join(outputDir, 'fast-locked');
      mkdirSync(lockedSubdirCaptured, { recursive: true });
      writeFileSync(join(outputDir, 'clip.bin'), Buffer.from([5, 6, 7]));

      const child = createFakeChildProcess();
      queueMicrotask(() => child.emit('close', 0));
      return child;
    });
    childProcessMocks.execFileCustom.mockResolvedValue({ stdout: '', stderr: '' });

    const onBinaryOutput = vi.fn(async () => undefined);
    const runner = new DockerSandboxRunner();

    await expect(
      runner.run({
        runId: 'final-scan-eacces-fail-closed',
        networkMode: 'none',
        timeoutMs: 5_000,
        binaryOutputFilePaths: ['clip.bin'],
        maxTotalOutputBytes: 1024 * 1024,
        onBinaryOutput,
        command: ['python3', '-c', 'pass'],
      }),
    ).rejects.toMatchObject({
      name: 'OpcError',
      code: 'VALIDATION_ERROR',
      message: 'Sandbox output directory became unreadable during quota inspection',
    });

    expect(onBinaryOutput).not.toHaveBeenCalled();
  });

  it('rejects non-"none" networkMode, image flag smuggling, and out-of-range resource bounds pre-launch without invoking spawn', async () => {
    const runner = new DockerSandboxRunner();

    // Reject every non-'none' networkMode before spawning Docker
    for (const badNetworkMode of ['restricted', 'host', 'bridge', '--network=host']) {
      await expect(
        runner.run({
          runId: 'bad-net-mode',
          networkMode: badNetworkMode as never,
          timeoutMs: 1_000,
          command: ['echo', 'hi'],
        }),
      ).rejects.toMatchObject({ name: 'OpcError', code: 'VALIDATION_ERROR' });
    }

    // Reject image flag smuggling (leading '-' or whitespace/option injection)
    for (const badImage of ['--network=host', '-v', '--privileged', 'python:3.11 --privileged', '']) {
      await expect(
        runner.run({
          runId: 'bad-image-flag',
          networkMode: 'none',
          timeoutMs: 1_000,
          image: badImage,
          command: ['echo', 'hi'],
        }),
      ).rejects.toMatchObject({ name: 'OpcError', code: 'VALIDATION_ERROR' });
    }

    // Reject out-of-range memoryMb ([16, 16384] integer)
    for (const badMemoryMb of [0, -1, 15, 16_385, 128.5, Number.NaN]) {
      await expect(
        runner.run({
          runId: 'bad-mem',
          networkMode: 'none',
          timeoutMs: 1_000,
          memoryMb: badMemoryMb,
          command: ['echo', 'hi'],
        }),
      ).rejects.toMatchObject({ name: 'OpcError', code: 'VALIDATION_ERROR' });
    }

    // Reject out-of-range cpus ((0, 64] finite)
    for (const badCpus of [0, -0.5, 64.1, Number.NaN, Number.POSITIVE_INFINITY]) {
      await expect(
        runner.run({
          runId: 'bad-cpus',
          networkMode: 'none',
          timeoutMs: 1_000,
          cpus: badCpus,
          command: ['echo', 'hi'],
        }),
      ).rejects.toMatchObject({ name: 'OpcError', code: 'VALIDATION_ERROR' });
    }

    // Reject out-of-range pidsLimit ([1, 4096] integer)
    for (const badPids of [0, -1, 4_097, 32.5, Number.NaN]) {
      await expect(
        runner.run({
          runId: 'bad-pids',
          networkMode: 'none',
          timeoutMs: 1_000,
          pidsLimit: badPids,
          command: ['echo', 'hi'],
        }),
      ).rejects.toMatchObject({ name: 'OpcError', code: 'VALIDATION_ERROR' });
    }

    expect(childProcessMocks.spawn).not.toHaveBeenCalled();
    expect(childProcessMocks.execFileCustom).not.toHaveBeenCalled();
  });

  it('strips host secret env vars from Docker CLI subprocess env (spawn and execFile) via buildCleanHostEnv', async () => {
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
      process.env[key] = `canary-secret-for-${key}`;
    }

    const observedSpawnEnvs: Array<Record<string, string | undefined>> = [];
    const observedExecFileEnvs: Array<Record<string, string | undefined>> = [];

    try {
      childProcessMocks.spawn.mockImplementation(
        (_bin: string, _args: string[], options?: { env?: Record<string, string | undefined> }) => {
          observedSpawnEnvs.push({ ...(options?.env ?? {}) });
          const child = createFakeChildProcess();
          queueMicrotask(() => child.emit('close', 0));
          return child;
        },
      );
      childProcessMocks.execFileCustom.mockImplementation(
        async (_bin: string, _args: string[], options?: { env?: Record<string, string | undefined> }) => {
          observedExecFileEnvs.push({ ...(options?.env ?? {}) });
          return { stdout: '', stderr: '' };
        },
      );

      const runner = new DockerSandboxRunner();
      const result = await runner.run({
        runId: 'clean-host-env',
        networkMode: 'none',
        timeoutMs: 5_000,
        command: ['echo', 'hi'],
      });

      expect(result.exitCode).toBe(0);
      expect(observedSpawnEnvs.length).toBeGreaterThanOrEqual(1);
      expect(observedExecFileEnvs.length).toBeGreaterThanOrEqual(1);

      for (const envObj of [...observedSpawnEnvs, ...observedExecFileEnvs]) {
        const upperKeys = new Set(Object.keys(envObj).map((k) => k.toUpperCase()));
        for (const secretKey of canaryKeys) {
          expect(upperKeys.has(secretKey)).toBe(false);
        }
        expect(JSON.stringify(envObj)).not.toContain('canary-secret-for-');
        expect(upperKeys.has('PATH')).toBe(true);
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

  it('rejects path traversal, forbidden segments, null bytes, and /output symlink escapes on both outputFilePaths and binaryOutputFilePaths', async () => {
    const runner = new DockerSandboxRunner();
    const invalidPaths = ['../escape', '/etc/passwd', '__proto__', 'constructor', 'a\0b'];

    for (const badPath of invalidPaths) {
      const badInputFiles: Record<string, string> = {};
      Object.defineProperty(badInputFiles, badPath, {
        value: 'payload',
        enumerable: true,
        configurable: true,
        writable: true,
      });

      await expect(
        runner.run({
          runId: 'bad-input-path',
          networkMode: 'none',
          timeoutMs: 1_000,
          inputFiles: badInputFiles,
          command: ['echo', 'hi'],
        }),
      ).rejects.toMatchObject({ name: 'OpcError', code: 'VALIDATION_ERROR' });

      await expect(
        runner.run({
          runId: 'bad-text-output-path',
          networkMode: 'none',
          timeoutMs: 1_000,
          outputFilePaths: [badPath],
          command: ['echo', 'hi'],
        }),
      ).rejects.toMatchObject({ name: 'OpcError', code: 'VALIDATION_ERROR' });

      await expect(
        runner.run({
          runId: 'bad-binary-output-path',
          networkMode: 'none',
          timeoutMs: 1_000,
          binaryOutputFilePaths: [badPath],
          command: ['echo', 'hi'],
        }),
      ).rejects.toMatchObject({ name: 'OpcError', code: 'VALIDATION_ERROR' });
    }
    expect(childProcessMocks.spawn).not.toHaveBeenCalled();

    // Symlink escape rejection on BOTH outputFilePaths and binaryOutputFilePaths
    const outsideDir = await makeTempDir('opc-sbx-escape-target-');
    const outsideSecretFile = join(outsideDir, 'secret.bin');
    await writeFile(outsideSecretFile, Buffer.from('HOST_SECRET_BYTES'));

    childProcessMocks.execFileCustom.mockResolvedValue({ stdout: '', stderr: '' });

    // Directory symlink escape on binaryOutputFilePaths ('junction' works unprivileged on Windows)
    childProcessMocks.spawn.mockImplementation((_bin: string, args: string[]) => {
      const outputDir = extractMountHostDir(args, ':/output:rw');
      symlinkSync(
        outsideDir,
        join(outputDir, 'dirlink'),
        process.platform === 'win32' ? 'junction' : 'dir',
      );
      const child = createFakeChildProcess();
      queueMicrotask(() => child.emit('close', 0));
      return child;
    });

    const onBinaryOutput = vi.fn(async () => undefined);
    await expect(
      runner.run({
        runId: 'binary-dir-symlink-escape',
        networkMode: 'none',
        timeoutMs: 5_000,
        binaryOutputFilePaths: ['dirlink/secret.bin'],
        onBinaryOutput,
        command: ['echo', 'hi'],
      }),
    ).rejects.toMatchObject({
      name: 'OpcError',
      code: 'VALIDATION_ERROR',
    });
    expect(onBinaryOutput).not.toHaveBeenCalled();

    // Directory symlink escape on text outputFilePaths
    await expect(
      runner.run({
        runId: 'text-dir-symlink-escape',
        networkMode: 'none',
        timeoutMs: 5_000,
        outputFilePaths: ['dirlink/secret.bin'],
        command: ['echo', 'hi'],
      }),
    ).rejects.toMatchObject({
      name: 'OpcError',
      code: 'VALIDATION_ERROR',
    });

    // File symlink escape on binaryOutputFilePaths when OS allows file symlinks
    const probeLinkPath = join(outsideDir, 'probe-file-link.bin');
    let canCreateFileSymlink = false;
    try {
      await symlink(outsideSecretFile, probeLinkPath, 'file');
      canCreateFileSymlink = true;
    } catch {
      canCreateFileSymlink = false;
    }
    if (canCreateFileSymlink) {
      childProcessMocks.spawn.mockImplementation((_bin: string, args: string[]) => {
        const outputDir = extractMountHostDir(args, ':/output:rw');
        symlinkSync(outsideSecretFile, join(outputDir, 'filelink.bin'), 'file');
        const child = createFakeChildProcess();
        queueMicrotask(() => child.emit('close', 0));
        return child;
      });
      await expect(
        runner.run({
          runId: 'binary-file-symlink-escape',
          networkMode: 'none',
          timeoutMs: 5_000,
          binaryOutputFilePaths: ['filelink.bin'],
          onBinaryOutput,
          command: ['echo', 'hi'],
        }),
      ).rejects.toMatchObject({
        name: 'OpcError',
        code: 'VALIDATION_ERROR',
      });
      expect(onBinaryOutput).not.toHaveBeenCalled();
    }
  });
});
