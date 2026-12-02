import { execFile, spawn } from 'node:child_process';
import type { Stats } from 'node:fs';
import { lstat, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, posix, relative, resolve, sep, win32 } from 'node:path';
import { promisify } from 'node:util';
import { OpcError } from '@opc/shared';
import type { SandboxRunRequest, SandboxRunResult, SandboxRunnerPort } from '../ports/sandbox-port.js';
import { createAbortError, throwIfAborted } from '../testing/abort.js';

const execFileAsync = promisify(execFile);

const DEFAULT_SANDBOX_IMAGE = 'python:3.11-alpine';
const DEFAULT_MEMORY_MB = 256;
const DEFAULT_CPUS = 0.5;
const DEFAULT_PIDS_LIMIT = 64;
const DEFAULT_MAX_OUTPUT_BYTES = 4 * 1024 * 1024;
const DEFAULT_MAX_CAPTURE_BYTES = 2 * 1024 * 1024;

const RUN_ID_PATTERN = /^[a-zA-Z0-9_-]{1,48}$/;
const IMAGE_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._/:@-]{0,255}$/;
const ENV_KEY_PATTERN = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;

const FORBIDDEN_PATH_SEGMENTS = new Set(['.', '..', '__proto__', 'constructor', 'prototype']);
const WINDOWS_RESERVED_DEVICE_NAMES = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;

const ALLOWED_HOST_ENV_UPPER = new Set([
  'PATH',
  'SYSTEMROOT',
  'WINDIR',
  'TEMP',
  'TMP',
  'USERPROFILE',
  'HOME',
  'HOMEDRIVE',
  'HOMEPATH',
  'APPDATA',
  'LOCALAPPDATA',
  'DOCKER_HOST',
  'DOCKER_TLS_VERIFY',
  'DOCKER_CERT_PATH',
  'DOCKER_CONFIG',
  'DOCKER_CONTEXT',
  'COMSPEC',
]);

/**
 * Configuration options for `DockerSandboxRunner`.
 */
export interface DockerSandboxRunnerOptions {
  readonly defaultImage?: string;
  readonly defaultMemoryMb?: number;
  readonly defaultCpus?: number;
  readonly defaultPidsLimit?: number;
  readonly maxOutputBytes?: number;
  readonly maxCaptureBytes?: number;
  readonly dockerBinary?: string;
  readonly containerNamePrefix?: string;
}

interface ValidatedRunConfig {
  readonly runId: string;
  readonly image: string;
  readonly command: readonly string[];
  readonly inputEntries: readonly (readonly [string, string | Uint8Array])[];
  readonly outputPaths: readonly string[];
  readonly envFlags: readonly string[];
  readonly timeoutMs: number;
  readonly memoryMb: number;
  readonly cpus: number;
  readonly pidsLimit: number;
}

function isErrnoException(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && 'code' in error;
}

function buildCleanHostEnv(): NodeJS.ProcessEnv {
  const clean: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined && ALLOWED_HOST_ENV_UPPER.has(key.toUpperCase())) {
      clean[key] = value;
    }
  }
  return clean;
}

function isStrictlyInsideDir(rootDir: string, candidatePath: string): boolean {
  const resolvedRoot = resolve(rootDir);
  const resolvedCandidate = resolve(candidatePath);
  const rel =
    process.platform === 'win32'
      ? relative(resolvedRoot.toLowerCase(), resolvedCandidate.toLowerCase())
      : relative(resolvedRoot, resolvedCandidate);
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

function validateRelativeSandboxPath(relPath: string, kind: 'input' | 'output'): readonly string[] {
  if (typeof relPath !== 'string' || relPath.length === 0) {
    throw new OpcError('VALIDATION_ERROR', `Empty sandbox ${kind} path is not allowed`);
  }
  if (relPath.includes('\0')) {
    throw new OpcError('VALIDATION_ERROR', `Null byte in sandbox ${kind} path is not allowed`, {
      relPath,
    });
  }
  if (relPath.includes('\\')) {
    throw new OpcError(
      'VALIDATION_ERROR',
      `Backslashes are not allowed in sandbox ${kind} path: ${relPath}`,
      { relPath },
    );
  }
  if (relPath.includes(':')) {
    throw new OpcError(
      'VALIDATION_ERROR',
      `Colons are not allowed in sandbox ${kind} path: ${relPath}`,
      { relPath },
    );
  }
  if (isAbsolute(relPath) || posix.isAbsolute(relPath) || win32.isAbsolute(relPath)) {
    throw new OpcError(
      'VALIDATION_ERROR',
      `Absolute paths are not allowed in sandbox ${kind} path: ${relPath}`,
      { relPath },
    );
  }

  const segments = relPath.split('/');
  for (const segment of segments) {
    if (segment.length === 0 || FORBIDDEN_PATH_SEGMENTS.has(segment)) {
      throw new OpcError(
        'VALIDATION_ERROR',
        `Unsafe path segment "${segment}" in sandbox ${kind} path: ${relPath}`,
        { relPath, segment },
      );
    }
    if (/[. ]$/.test(segment)) {
      throw new OpcError(
        'VALIDATION_ERROR',
        `Trailing dot or space in segment "${segment}" is not allowed in sandbox ${kind} path: ${relPath}`,
        { relPath, segment },
      );
    }
    const dotIndex = segment.indexOf('.');
    const baseName = dotIndex === -1 ? segment : segment.slice(0, dotIndex);
    if (WINDOWS_RESERVED_DEVICE_NAMES.test(baseName)) {
      throw new OpcError(
        'VALIDATION_ERROR',
        `Reserved DOS device name "${segment}" is not allowed in sandbox ${kind} path: ${relPath}`,
        { relPath, segment },
      );
    }
  }
  return segments;
}

function resolveContainedPath(baseDir: string, relPath: string, kind: 'input' | 'output'): string {
  const segments = validateRelativeSandboxPath(relPath, kind);
  const resolvedBase = resolve(baseDir);
  const target = resolve(resolvedBase, ...segments);
  if (!isStrictlyInsideDir(resolvedBase, target)) {
    throw new OpcError(
      'VALIDATION_ERROR',
      `Sandbox ${kind} path escapes staging directory: ${relPath}`,
      { relPath },
    );
  }
  return target;
}

function appendBoundedChunk(
  chunks: string[],
  currentBytes: number,
  chunk: Buffer,
  maxBytes: number,
  truncatedFlag: { value: boolean },
): number {
  if (truncatedFlag.value) {
    return currentBytes;
  }
  const remaining = maxBytes - currentBytes;
  if (remaining <= 0) {
    truncatedFlag.value = true;
    chunks.push('\n[output truncated]');
    return currentBytes;
  }
  if (chunk.byteLength <= remaining) {
    chunks.push(chunk.toString('utf8'));
    return currentBytes + chunk.byteLength;
  }
  chunks.push(chunk.subarray(0, remaining).toString('utf8'));
  chunks.push('\n[output truncated]');
  truncatedFlag.value = true;
  return maxBytes;
}

async function readContainedOutputFile(
  realOutputRoot: string,
  relPath: string,
  maxOutputBytes: number,
): Promise<string | undefined> {
  const segments = validateRelativeSandboxPath(relPath, 'output');
  const expectedTarget = resolveContainedPath(realOutputRoot, relPath, 'output');

  let cursor = realOutputRoot;
  for (let i = 0; i < segments.length; i += 1) {
    const segment = segments[i]!;
    cursor = join(cursor, segment);

    let entryStat: Stats;
    try {
      entryStat = await lstat(cursor);
    } catch (error: unknown) {
      if (isErrnoException(error) && error.code === 'ENOENT') {
        return undefined;
      }
      throw error;
    }

    if (entryStat.isSymbolicLink()) {
      throw new OpcError(
        'VALIDATION_ERROR',
        `Refusing symlink in sandbox output path: ${relPath}`,
        { relPath, segment },
      );
    }

    const isLeaf = i === segments.length - 1;
    if (!isLeaf && !entryStat.isDirectory()) {
      throw new OpcError(
        'VALIDATION_ERROR',
        `Expected directory segment in sandbox output path: ${relPath}`,
        { relPath, segment },
      );
    }
    if (isLeaf && !entryStat.isFile()) {
      throw new OpcError(
        'VALIDATION_ERROR',
        `Sandbox output path is not a regular file: ${relPath}`,
        { relPath },
      );
    }
  }

  const realTarget = await realpath(expectedTarget);
  if (!isStrictlyInsideDir(realOutputRoot, realTarget)) {
    throw new OpcError(
      'VALIDATION_ERROR',
      `Sandbox output path escapes staging directory: ${relPath}`,
      { relPath },
    );
  }

  const targetStat = await lstat(realTarget);
  if (targetStat.isSymbolicLink() || !targetStat.isFile()) {
    throw new OpcError(
      'VALIDATION_ERROR',
      `Sandbox output target is not a safe regular file: ${relPath}`,
      { relPath },
    );
  }

  if (targetStat.size > maxOutputBytes) {
    throw new OpcError(
      'VALIDATION_ERROR',
      `Sandbox output file exceeds maxOutputBytes (${maxOutputBytes}): ${relPath}`,
      { relPath, size: targetStat.size, maxOutputBytes },
    );
  }

  return await readFile(realTarget, 'utf8');
}

async function forceRemoveContainer(
  dockerBinary: string,
  containerName: string,
  runId: string,
  hostEnv: NodeJS.ProcessEnv,
  forceKillFirst: boolean,
): Promise<void> {
  if (forceKillFirst) {
    try {
      await execFileAsync(dockerBinary, ['rm', '-f', containerName], {
        env: hostEnv,
        timeout: 5_000,
        windowsHide: true,
      });
    } catch {
      // Ignore errors when container was already pruned by --rm or never created.
    }
  }

  let sawEmptyAfterForceKill = false;
  for (let attempt = 0; attempt < 20; attempt += 1) {
    try {
      const { stdout } = await execFileAsync(
        dockerBinary,
        ['ps', '-a', '-q', '--filter', `label=opc.run_id=${runId}`],
        {
          env: hostEnv,
          timeout: 3_000,
          windowsHide: true,
        },
      );
      if (stdout.trim().length === 0) {
        if (forceKillFirst && !sawEmptyAfterForceKill) {
          sawEmptyAfterForceKill = true;
          await new Promise((resolveDelay) => setTimeout(resolveDelay, 300));
          continue;
        }
        return;
      }
      sawEmptyAfterForceKill = false;
      const containerIds = stdout
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter((line) => line.length > 0);
      await execFileAsync(dockerBinary, ['rm', '-f', containerName, ...containerIds], {
        env: hostEnv,
        timeout: 3_000,
        windowsHide: true,
      }).catch(() => undefined);
    } catch {
      return;
    }
    await new Promise((resolveDelay) => setTimeout(resolveDelay, 50));
  }
}

/**
 * Hardened `SandboxRunnerPort` implementation backed by local Docker Engine.
 * Enforces read-only rootfs, network isolation (`--network=none`), dropped capabilities,
 * strict input/output path containment, symlink escape rejection, and zero orphan cleanup.
 */
export class DockerSandboxRunner implements SandboxRunnerPort {
  private readonly defaultImage: string;
  private readonly defaultMemoryMb: number;
  private readonly defaultCpus: number;
  private readonly defaultPidsLimit: number;
  private readonly maxOutputBytes: number;
  private readonly maxCaptureBytes: number;
  private readonly dockerBinary: string;
  private readonly containerNamePrefix: string;

  constructor(options: DockerSandboxRunnerOptions = {}) {
    const envImage = (process.env.OPC_SANDBOX_IMAGE ?? '').trim();
    this.defaultImage = (options.defaultImage ?? (envImage || DEFAULT_SANDBOX_IMAGE)).trim();
    this.defaultMemoryMb = options.defaultMemoryMb ?? DEFAULT_MEMORY_MB;
    this.defaultCpus = options.defaultCpus ?? DEFAULT_CPUS;
    this.defaultPidsLimit = options.defaultPidsLimit ?? DEFAULT_PIDS_LIMIT;
    this.maxOutputBytes = options.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES;
    this.maxCaptureBytes = options.maxCaptureBytes ?? DEFAULT_MAX_CAPTURE_BYTES;
    this.dockerBinary = options.dockerBinary ?? 'docker';
    this.containerNamePrefix = options.containerNamePrefix ?? 'opc-sbx-';
  }

  async run(req: SandboxRunRequest): Promise<SandboxRunResult> {
    const config = this.validateRequest(req);
    throwIfAborted(req.signal);

    const hostEnv = buildCleanHostEnv();
    const containerName = `${this.containerNamePrefix}${config.runId}`;
    const stagingRoot = await mkdtemp(join(tmpdir(), `opc-sbx-${config.runId}-`));
    const inputDir = join(stagingRoot, 'input');
    const outputDir = join(stagingRoot, 'output');

    let containerNeedsCleanup = false;
    let forceKillOnCleanup = true;

    try {
      await mkdir(inputDir, { recursive: true });
      await mkdir(outputDir, { recursive: true });

      const realInputDir = await realpath(inputDir);
      const realOutputDir = await realpath(outputDir);

      for (const [relPath, content] of config.inputEntries) {
        const targetPath = resolveContainedPath(realInputDir, relPath, 'input');
        await mkdir(dirname(targetPath), { recursive: true });
        await writeFile(targetPath, content);
      }

      const dockerArgs: string[] = [
        'run',
        '--rm',
        '--name',
        containerName,
        '--label',
        'opc.managed=true',
        '--label',
        `opc.run_id=${config.runId}`,
        '--network=none',
        '--read-only',
        '--tmpfs',
        '/tmp:rw,noexec,nosuid,size=64m',
        '--cap-drop=ALL',
        '--security-opt=no-new-privileges',
        `--memory=${config.memoryMb}m`,
        `--pids-limit=${config.pidsLimit}`,
        `--cpus=${config.cpus}`,
        '-v',
        `${realInputDir}:/input:ro`,
        '-v',
        `${realOutputDir}:/output:rw`,
        ...config.envFlags,
        config.image,
        ...config.command,
      ];

      containerNeedsCleanup = true;
      const startedAt = Date.now();
      const execResult = await this.executeDockerRun(
        dockerArgs,
        containerName,
        config.runId,
        config.timeoutMs,
        hostEnv,
        req.signal,
      );
      const durationMs = Date.now() - startedAt;
      forceKillOnCleanup = execResult.timedOut || execResult.aborted;

      // Guarantee container death and removal BEFORE inspecting /output or returning
      // (prevents TOCTOU / torn reads if SIGKILL killed the docker CLI ahead of `docker rm -f`).
      await forceRemoveContainer(
        this.dockerBinary,
        containerName,
        config.runId,
        hostEnv,
        forceKillOnCleanup,
      );
      containerNeedsCleanup = false;

      if (execResult.aborted) {
        throw createAbortError(req.signal);
      }

      const outputs: Record<string, string> = {};
      if (!execResult.timedOut) {
        for (const relPath of config.outputPaths) {
          const fileContents = await readContainedOutputFile(
            realOutputDir,
            relPath,
            this.maxOutputBytes,
          );
          if (fileContents !== undefined) {
            Object.defineProperty(outputs, relPath, {
              value: fileContents,
              enumerable: true,
              configurable: true,
              writable: true,
            });
          }
        }
      }

      return {
        runId: config.runId,
        exitCode: execResult.timedOut ? null : execResult.exitCode,
        stdout: execResult.stdout,
        stderr: execResult.stderr,
        timedOut: execResult.timedOut,
        durationMs,
        outputs,
      };
    } finally {
      if (containerNeedsCleanup) {
        await forceRemoveContainer(
          this.dockerBinary,
          containerName,
          config.runId,
          hostEnv,
          forceKillOnCleanup,
        );
      }
      await rm(stagingRoot, { recursive: true, force: true });
    }
  }

  private validateRequest(req: SandboxRunRequest): ValidatedRunConfig {
    if (!RUN_ID_PATTERN.test(req.runId)) {
      throw new OpcError(
        'VALIDATION_ERROR',
        'Invalid sandbox runId: must match /^[a-zA-Z0-9_-]{1,48}$/',
        { runId: req.runId },
      );
    }

    if (req.networkMode !== 'none') {
      throw new OpcError(
        'VALIDATION_ERROR',
        `Unsupported networkMode "${String(req.networkMode)}": only 'none' is supported until an egress proxy is configured`,
        { networkMode: req.networkMode },
      );
    }

    if (!Number.isSafeInteger(req.timeoutMs) || req.timeoutMs <= 0) {
      throw new OpcError('VALIDATION_ERROR', 'Sandbox timeoutMs must be a positive integer', {
        timeoutMs: req.timeoutMs,
      });
    }

    const image = (req.image ?? this.defaultImage).trim();
    if (!IMAGE_PATTERN.test(image) || /\s/.test(image) || image.startsWith('-')) {
      throw new OpcError('VALIDATION_ERROR', `Invalid sandbox image reference: "${image}"`, {
        image,
      });
    }

    if (!Array.isArray(req.command) || req.command.length === 0) {
      throw new OpcError('VALIDATION_ERROR', 'Sandbox command must be a non-empty array');
    }
    for (let i = 0; i < req.command.length; i += 1) {
      const part = req.command[i];
      if (typeof part !== 'string' || part.includes('\0') || (i === 0 && part.trim().length === 0)) {
        throw new OpcError('VALIDATION_ERROR', 'Sandbox command contains an invalid argument', {
          index: i,
        });
      }
    }

    const memoryMb = req.memoryMb ?? this.defaultMemoryMb;
    if (!Number.isSafeInteger(memoryMb) || memoryMb < 16 || memoryMb > 16_384) {
      throw new OpcError('VALIDATION_ERROR', 'Sandbox memoryMb must be an integer in [16, 16384]', {
        memoryMb,
      });
    }

    const cpus = req.cpus ?? this.defaultCpus;
    if (!Number.isFinite(cpus) || cpus <= 0 || cpus > 64) {
      throw new OpcError('VALIDATION_ERROR', 'Sandbox cpus must be a finite number in (0, 64]', {
        cpus,
      });
    }

    const pidsLimit = req.pidsLimit ?? this.defaultPidsLimit;
    if (!Number.isSafeInteger(pidsLimit) || pidsLimit < 1 || pidsLimit > 4096) {
      throw new OpcError('VALIDATION_ERROR', 'Sandbox pidsLimit must be an integer in [1, 4096]', {
        pidsLimit,
      });
    }

    const inputEntries = req.inputFiles ? Object.entries(req.inputFiles) : [];
    for (const [relPath] of inputEntries) {
      validateRelativeSandboxPath(relPath, 'input');
    }

    const outputPaths: string[] = [];
    const seenOutputs = new Set<string>();
    if (req.outputFilePaths) {
      for (const relPath of req.outputFilePaths) {
        validateRelativeSandboxPath(relPath, 'output');
        if (!seenOutputs.has(relPath)) {
          seenOutputs.add(relPath);
          outputPaths.push(relPath);
        }
      }
    }

    const envFlags: string[] = [];
    if (req.env) {
      for (const [key, value] of Object.entries(req.env)) {
        if (!ENV_KEY_PATTERN.test(key)) {
          throw new OpcError('VALIDATION_ERROR', `Invalid sandbox env variable name: ${key}`, {
            key,
          });
        }
        if (typeof value !== 'string' || /[\0\r\n]/.test(value)) {
          throw new OpcError(
            'VALIDATION_ERROR',
            `Invalid sandbox env variable value for key: ${key}`,
            { key },
          );
        }
        envFlags.push('-e', `${key}=${value}`);
      }
    }

    return {
      runId: req.runId,
      image,
      command: req.command,
      inputEntries,
      outputPaths,
      envFlags,
      timeoutMs: req.timeoutMs,
      memoryMb,
      cpus,
      pidsLimit,
    };
  }

  private async executeDockerRun(
    dockerArgs: readonly string[],
    containerName: string,
    runId: string,
    timeoutMs: number,
    hostEnv: NodeJS.ProcessEnv,
    signal?: AbortSignal,
  ): Promise<{
    readonly exitCode: number | null;
    readonly stdout: string;
    readonly stderr: string;
    readonly timedOut: boolean;
    readonly aborted: boolean;
  }> {
    if (signal?.aborted) {
      return {
        exitCode: null,
        stdout: '',
        stderr: '',
        timedOut: false,
        aborted: true,
      };
    }

    return await new Promise((resolvePromise, rejectPromise) => {
      const child = spawn(this.dockerBinary, [...dockerArgs], {
        env: hostEnv,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      });

      const stdoutChunks: string[] = [];
      const stderrChunks: string[] = [];
      let stdoutBytes = 0;
      let stderrBytes = 0;
      const stdoutTruncated = { value: false };
      const stderrTruncated = { value: false };

      let timedOut = false;
      let aborted = false;
      let settled = false;
      let killGraceTimer: NodeJS.Timeout | undefined;

      const terminateContainer = (): void => {
        void execFileAsync(this.dockerBinary, ['rm', '-f', containerName], {
          env: hostEnv,
          timeout: 4_000,
          windowsHide: true,
        }).catch(() => undefined);

        if (!killGraceTimer) {
          killGraceTimer = setTimeout(() => {
            if (!settled) {
              child.kill('SIGKILL');
            }
          }, 500);
          killGraceTimer.unref();
        }
      };

      const timeoutTimer = setTimeout(() => {
        timedOut = true;
        terminateContainer();
      }, timeoutMs);

      const onAbort = (): void => {
        aborted = true;
        terminateContainer();
      };

      signal?.addEventListener('abort', onAbort, { once: true });

      const cleanupListeners = (): void => {
        clearTimeout(timeoutTimer);
        if (killGraceTimer) {
          clearTimeout(killGraceTimer);
        }
        signal?.removeEventListener('abort', onAbort);
      };

      child.stdout.on('data', (chunk: Buffer) => {
        stdoutBytes = appendBoundedChunk(
          stdoutChunks,
          stdoutBytes,
          chunk,
          this.maxCaptureBytes,
          stdoutTruncated,
        );
      });

      child.stderr.on('data', (chunk: Buffer) => {
        stderrBytes = appendBoundedChunk(
          stderrChunks,
          stderrBytes,
          chunk,
          this.maxCaptureBytes,
          stderrTruncated,
        );
      });

      child.on('error', (error: Error) => {
        if (settled) {
          return;
        }
        settled = true;
        cleanupListeners();
        rejectPromise(
          new OpcError('VALIDATION_ERROR', `Failed to launch docker sandbox (${runId}): ${error.message}`, {
            runId,
            cause: error.message,
          }),
        );
      });

      child.on('close', (code: number | null) => {
        if (settled) {
          return;
        }
        settled = true;
        cleanupListeners();
        resolvePromise({
          exitCode: code,
          stdout: stdoutChunks.join(''),
          stderr: stderrChunks.join(''),
          timedOut,
          aborted,
        });
      });
    });
  }
}
