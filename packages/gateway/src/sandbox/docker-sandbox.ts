import { execFile, spawn } from 'node:child_process';
import type { Stats } from 'node:fs';
import {
  chmod,
  copyFile,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  writeFile,
} from 'node:fs/promises';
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
const DEFAULT_TMPFS_SIZE_MB = 64;
const MIN_TMPFS_SIZE_MB = 16;
const MAX_TMPFS_SIZE_MB = 512;
const DEFAULT_MAX_OUTPUT_BYTES = 4 * 1024 * 1024;
const DEFAULT_MAX_CAPTURE_BYTES = 2 * 1024 * 1024;
const MAX_HOST_INPUT_FILES = 8;
const MAX_BINARY_OUTPUT_FILES = 8;
const DEFAULT_MAX_STAGED_INPUT_BYTES = 200 * 1024 * 1024;
const DEFAULT_MAX_BINARY_OUTPUT_BYTES = 64 * 1024 * 1024;
const DEFAULT_MAX_TOTAL_OUTPUT_BYTES = 256 * 1024 * 1024;
const DEFAULT_MAX_TOTAL_OUTPUT_FILES = 32;
const OUTPUT_WATCHDOG_INTERVAL_MS = 500;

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
  readonly inputHostEntries: readonly (readonly [string, string])[];
  readonly outputPaths: readonly string[];
  readonly binaryOutputPaths: readonly string[];
  readonly envFlags: readonly string[];
  readonly hasExplicitHomeEnv: boolean;
  readonly timeoutMs: number;
  readonly memoryMb: number;
  readonly cpus: number;
  readonly pidsLimit: number;
  readonly tmpfsSizeMb: number;
  readonly maxStagedInputBytes: number;
  readonly maxBinaryOutputBytes: number;
  readonly maxTotalOutputBytes: number;
  readonly maxTotalOutputFiles: number;
  readonly enableOutputWatchdog: boolean;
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

export interface ResolveSandboxUserSpecParams {
  readonly platform?: NodeJS.Platform;
  readonly outputDirStat?: Pick<Stats, 'uid' | 'gid'>;
  readonly geteuid?: (() => number) | undefined;
  readonly getegid?: (() => number) | undefined;
  readonly getuid?: (() => number) | undefined;
  readonly getgid?: (() => number) | undefined;
}

function readValidPosixId(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

/**
 * Resolves the numeric `uid:gid` passed to `docker run --user` on native Linux hosts so
 * containers launched with `--cap-drop=ALL` (which drops `CAP_DAC_OVERRIDE`) run as the exact
 * owner of the bind-mounted `/input` and `/output` staging directories rather than UID 0.
 *
 * Assumes a standard Linux Docker Engine with direct 1:1 container-to-host UID/GID mapping
 * (as used on standard Linux servers and Ubuntu CI runners); rootless or user-namespace-remapped
 * Docker daemons where container UID 0 maps to the host user are outside this assumption.
 *
 * Returns `undefined` on non-Linux hosts (Windows/macOS Docker Desktop VM bind-mount layers)
 * or if numeric ownership cannot be resolved safely.
 */
export function resolveSandboxContainerUserSpec(
  params: ResolveSandboxUserSpecParams = {},
): string | undefined {
  const platform = params.platform ?? process.platform;
  if (platform !== 'linux') {
    return undefined;
  }

  const uid =
    readValidPosixId(params.outputDirStat?.uid) ??
    readValidPosixId((params.geteuid ?? process.geteuid)?.()) ??
    readValidPosixId((params.getuid ?? process.getuid)?.());
  const gid =
    readValidPosixId(params.outputDirStat?.gid) ??
    readValidPosixId((params.getegid ?? process.getegid)?.()) ??
    readValidPosixId((params.getgid ?? process.getgid)?.());

  if (uid === undefined || gid === undefined) {
    return undefined;
  }
  return `${uid}:${gid}`;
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

async function resolveContainedOutputFile(
  realOutputRoot: string,
  relPath: string,
  maxOutputBytes: number,
): Promise<{ readonly path: string; readonly byteLength: number } | undefined> {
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

  return {
    path: realTarget,
    byteLength: targetStat.size,
  };
}

async function readContainedOutputFile(
  realOutputRoot: string,
  relPath: string,
  maxOutputBytes: number,
): Promise<string | undefined> {
  const resolved = await resolveContainedOutputFile(realOutputRoot, relPath, maxOutputBytes);
  if (resolved === undefined) {
    return undefined;
  }
  return await readFile(resolved.path, 'utf8');
}

async function scanDirectoryUsage(
  rootDir: string,
  maxTotalBytes: number,
  maxTotalFiles: number,
): Promise<{ readonly totalBytes: number; readonly fileCount: number; readonly exceeded: boolean }> {
  let totalBytes = 0;
  let fileCount = 0;
  const stack: string[] = [rootDir];

  while (stack.length > 0) {
    const currentDir = stack.pop()!;
    let entries: string[];
    try {
      entries = await readdir(currentDir);
    } catch (error: unknown) {
      if (isErrnoException(error) && (error.code === 'ENOENT' || error.code === 'ENOTDIR')) {
        continue;
      }
      throw error;
    }

    for (const name of entries) {
      const entryPath = join(currentDir, name);
      let entryStat: Stats;
      try {
        entryStat = await lstat(entryPath);
      } catch (error: unknown) {
        if (isErrnoException(error) && error.code === 'ENOENT') {
          continue;
        }
        throw error;
      }

      if (entryStat.isSymbolicLink()) {
        fileCount += 1;
      } else if (entryStat.isDirectory()) {
        stack.push(entryPath);
      } else {
        fileCount += 1;
        totalBytes += entryStat.size;
      }

      if (totalBytes > maxTotalBytes || fileCount > maxTotalFiles) {
        return { totalBytes, fileCount, exceeded: true };
      }
    }
  }

  return { totalBytes, fileCount, exceeded: false };
}

async function restoreStagingDirectoryPermissions(rootDir: string): Promise<void> {
  let rootStat: Stats;
  try {
    rootStat = await lstat(rootDir);
  } catch {
    return;
  }
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    return;
  }

  let realRoot: string;
  try {
    realRoot = await realpath(rootDir);
  } catch {
    return;
  }

  const stack: string[] = [realRoot];
  while (stack.length > 0) {
    const currentDir = stack.pop()!;
    if (currentDir !== realRoot && !isStrictlyInsideDir(realRoot, currentDir)) {
      continue;
    }

    let dirStat: Stats;
    try {
      dirStat = await lstat(currentDir);
    } catch {
      continue;
    }
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
      continue;
    }

    if ((dirStat.mode & 0o700) !== 0o700) {
      await chmod(currentDir, 0o700).catch(() => undefined);
    }

    let entries: string[];
    try {
      entries = await readdir(currentDir);
    } catch {
      continue;
    }

    for (const name of entries) {
      const entryPath = join(currentDir, name);
      if (!isStrictlyInsideDir(realRoot, entryPath)) {
        continue;
      }
      let entryStat: Stats;
      try {
        entryStat = await lstat(entryPath);
      } catch {
        continue;
      }
      if (entryStat.isSymbolicLink()) {
        // Never follow or chmod symlinks; rm() unlinks the symlink itself.
        continue;
      }
      if (entryStat.isDirectory()) {
        stack.push(entryPath);
      }
    }
  }
}

async function forceRemoveContainer(
  dockerBinary: string,
  containerName: string,
  runId: string,
  hostEnv: NodeJS.ProcessEnv,
  forceKillFirst: boolean,
): Promise<boolean> {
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
        return true;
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
      return false;
    }
    await new Promise((resolveDelay) => setTimeout(resolveDelay, 50));
  }
  return false;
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
    let containerConfirmedDead = true;
    let forceKillOnCleanup = true;

    try {
      await mkdir(inputDir, { recursive: true });
      await mkdir(outputDir, { recursive: true });

      const realInputDir = await realpath(inputDir);
      const realOutputDir = await realpath(outputDir);
      const outputDirStat = await lstat(realOutputDir);
      const containerUser = resolveSandboxContainerUserSpec({ outputDirStat });

      for (const [relPath, content] of config.inputEntries) {
        throwIfAborted(req.signal);
        const targetPath = resolveContainedPath(realInputDir, relPath, 'input');
        await mkdir(dirname(targetPath), { recursive: true });
        await writeFile(targetPath, content);
      }

      if (config.inputHostEntries.length > 0) {
        let totalStagedBytes = 0;
        const verifiedHostFiles: { readonly relPath: string; readonly hostPath: string }[] = [];
        for (const [relPath, hostPath] of config.inputHostEntries) {
          throwIfAborted(req.signal);
          let hostStat: Stats;
          try {
            hostStat = await lstat(hostPath);
          } catch (error: unknown) {
            throw new OpcError(
              'VALIDATION_ERROR',
              `Sandbox input host file is not accessible: ${relPath}`,
              {
                relPath,
                cause: error instanceof Error ? error.message : 'stat_failed',
              },
            );
          }
          if (hostStat.isSymbolicLink() || !hostStat.isFile()) {
            throw new OpcError(
              'VALIDATION_ERROR',
              `Sandbox input host file must be a regular non-symlink file: ${relPath}`,
              { relPath },
            );
          }
          totalStagedBytes += hostStat.size;
          if (totalStagedBytes > config.maxStagedInputBytes) {
            throw new OpcError(
              'VALIDATION_ERROR',
              `Sandbox staged input files exceed maxStagedInputBytes (${config.maxStagedInputBytes})`,
              {
                stagedBytes: totalStagedBytes,
                maxStagedInputBytes: config.maxStagedInputBytes,
              },
            );
          }
          verifiedHostFiles.push({ relPath, hostPath });
        }

        for (const { relPath, hostPath } of verifiedHostFiles) {
          throwIfAborted(req.signal);
          const targetPath = resolveContainedPath(realInputDir, relPath, 'input');
          await mkdir(dirname(targetPath), { recursive: true });
          await copyFile(hostPath, targetPath);
        }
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
        `/tmp:rw,noexec,nosuid,size=${config.tmpfsSizeMb}m`,
        '--cap-drop=ALL',
        '--security-opt=no-new-privileges',
        ...(containerUser !== undefined ? ['--user', containerUser] : []),
        ...(!config.hasExplicitHomeEnv ? ['-e', 'HOME=/tmp'] : []),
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
      containerConfirmedDead = false;
      const startedAt = Date.now();
      const execResult = await this.executeDockerRun(
        dockerArgs,
        containerName,
        config.runId,
        config.timeoutMs,
        hostEnv,
        req.signal,
        config.enableOutputWatchdog
          ? {
              realOutputDir,
              maxTotalOutputBytes: config.maxTotalOutputBytes,
              maxTotalOutputFiles: config.maxTotalOutputFiles,
            }
          : undefined,
      );
      const durationMs = Date.now() - startedAt;
      forceKillOnCleanup =
        execResult.timedOut ||
        execResult.aborted ||
        execResult.outputQuotaExceeded ||
        execResult.outputInspectionFailed;

      // Guarantee positive container death and removal BEFORE inspecting /output or returning
      // (prevents TOCTOU / torn reads if SIGKILL killed the docker CLI ahead of `docker rm -f`).
      const confirmedDead = await forceRemoveContainer(
        this.dockerBinary,
        containerName,
        config.runId,
        hostEnv,
        forceKillOnCleanup,
      );
      if (!confirmedDead) {
        containerNeedsCleanup = true;
        containerConfirmedDead = false;
        forceKillOnCleanup = true;
        throw new OpcError(
          'UNKNOWN_EXTERNAL_EFFECT',
          `Failed to confirm sandbox container termination for run ${config.runId}`,
          { runId: config.runId, containerName },
        );
      }
      containerNeedsCleanup = false;
      containerConfirmedDead = true;

      if (execResult.aborted) {
        throw createAbortError(req.signal);
      }

      if (execResult.outputQuotaExceeded) {
        throw new OpcError(
          'VALIDATION_ERROR',
          'Sandbox output directory exceeded storage ceiling',
          {
            runId: config.runId,
            totalBytes: execResult.outputQuotaBytes,
            fileCount: execResult.outputQuotaFiles,
            maxTotalOutputBytes: config.maxTotalOutputBytes,
            maxTotalOutputFiles: config.maxTotalOutputFiles,
          },
        );
      }

      if (execResult.outputInspectionFailed) {
        throw new OpcError(
          'VALIDATION_ERROR',
          'Sandbox output directory became unreadable during quota inspection',
          {
            runId: config.runId,
            errorCode: execResult.outputInspectionErrorCode ?? 'SCAN_FAILED',
          },
        );
      }

      if (!execResult.timedOut && config.enableOutputWatchdog) {
        let finalUsage: {
          readonly totalBytes: number;
          readonly fileCount: number;
          readonly exceeded: boolean;
        };
        try {
          finalUsage = await scanDirectoryUsage(
            realOutputDir,
            config.maxTotalOutputBytes,
            config.maxTotalOutputFiles,
          );
        } catch (error: unknown) {
          throw new OpcError(
            'VALIDATION_ERROR',
            'Sandbox output directory became unreadable during quota inspection',
            {
              runId: config.runId,
              errorCode: isErrnoException(error) ? (error.code ?? 'SCAN_FAILED') : 'SCAN_FAILED',
            },
          );
        }
        if (finalUsage.exceeded) {
          throw new OpcError(
            'VALIDATION_ERROR',
            'Sandbox output directory exceeded storage ceiling',
            {
              runId: config.runId,
              totalBytes: finalUsage.totalBytes,
              fileCount: finalUsage.fileCount,
              maxTotalOutputBytes: config.maxTotalOutputBytes,
              maxTotalOutputFiles: config.maxTotalOutputFiles,
            },
          );
        }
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

        for (const relPath of config.binaryOutputPaths) {
          throwIfAborted(req.signal);
          const resolved = await resolveContainedOutputFile(
            realOutputDir,
            relPath,
            config.maxBinaryOutputBytes,
          );
          if (resolved !== undefined && req.onBinaryOutput !== undefined) {
            await req.onBinaryOutput(relPath, resolved.path, resolved.byteLength);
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
        containerConfirmedDead = await forceRemoveContainer(
          this.dockerBinary,
          containerName,
          config.runId,
          hostEnv,
          forceKillOnCleanup,
        );
      }
      if (containerConfirmedDead) {
        await restoreStagingDirectoryPermissions(stagingRoot);
        await rm(stagingRoot, { recursive: true, force: true }).catch(() => undefined);
      }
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

    const tmpfsSizeMb = req.tmpfsSizeMb ?? DEFAULT_TMPFS_SIZE_MB;
    if (
      !Number.isSafeInteger(tmpfsSizeMb) ||
      tmpfsSizeMb < MIN_TMPFS_SIZE_MB ||
      tmpfsSizeMb > MAX_TMPFS_SIZE_MB
    ) {
      throw new OpcError(
        'VALIDATION_ERROR',
        `Sandbox tmpfsSizeMb must be an integer in [${MIN_TMPFS_SIZE_MB}, ${MAX_TMPFS_SIZE_MB}]`,
        { tmpfsSizeMb },
      );
    }

    const maxStagedInputBytes = req.maxStagedInputBytes ?? DEFAULT_MAX_STAGED_INPUT_BYTES;
    if (!Number.isSafeInteger(maxStagedInputBytes) || maxStagedInputBytes <= 0) {
      throw new OpcError(
        'VALIDATION_ERROR',
        'Sandbox maxStagedInputBytes must be a positive integer',
        { maxStagedInputBytes },
      );
    }

    const maxBinaryOutputBytes = req.maxBinaryOutputBytes ?? DEFAULT_MAX_BINARY_OUTPUT_BYTES;
    if (!Number.isSafeInteger(maxBinaryOutputBytes) || maxBinaryOutputBytes <= 0) {
      throw new OpcError(
        'VALIDATION_ERROR',
        'Sandbox maxBinaryOutputBytes must be a positive integer',
        { maxBinaryOutputBytes },
      );
    }

    const maxTotalOutputBytes = req.maxTotalOutputBytes ?? DEFAULT_MAX_TOTAL_OUTPUT_BYTES;
    if (!Number.isSafeInteger(maxTotalOutputBytes) || maxTotalOutputBytes <= 0) {
      throw new OpcError(
        'VALIDATION_ERROR',
        'Sandbox maxTotalOutputBytes must be a positive integer',
        { maxTotalOutputBytes },
      );
    }

    const maxTotalOutputFiles = req.maxTotalOutputFiles ?? DEFAULT_MAX_TOTAL_OUTPUT_FILES;
    if (!Number.isSafeInteger(maxTotalOutputFiles) || maxTotalOutputFiles <= 0) {
      throw new OpcError(
        'VALIDATION_ERROR',
        'Sandbox maxTotalOutputFiles must be a positive integer',
        { maxTotalOutputFiles },
      );
    }

    const inputEntries = req.inputFiles ? Object.entries(req.inputFiles) : [];
    const seenInputRelPaths = new Set<string>();
    for (const [relPath] of inputEntries) {
      validateRelativeSandboxPath(relPath, 'input');
      seenInputRelPaths.add(process.platform === 'win32' ? relPath.toLowerCase() : relPath);
    }

    const inputHostEntries = req.inputHostFiles ? Object.entries(req.inputHostFiles) : [];
    if (inputHostEntries.length > MAX_HOST_INPUT_FILES) {
      throw new OpcError(
        'VALIDATION_ERROR',
        `Sandbox inputHostFiles exceeds maximum of ${MAX_HOST_INPUT_FILES} files`,
        { count: inputHostEntries.length, max: MAX_HOST_INPUT_FILES },
      );
    }
    for (const [relPath, hostPath] of inputHostEntries) {
      validateRelativeSandboxPath(relPath, 'input');
      const normalizedKey = process.platform === 'win32' ? relPath.toLowerCase() : relPath;
      if (seenInputRelPaths.has(normalizedKey)) {
        throw new OpcError(
          'VALIDATION_ERROR',
          `Duplicate sandbox input path between inputFiles and inputHostFiles: ${relPath}`,
          { relPath },
        );
      }
      seenInputRelPaths.add(normalizedKey);
      if (typeof hostPath !== 'string' || hostPath.trim().length === 0 || hostPath.includes('\0')) {
        throw new OpcError(
          'VALIDATION_ERROR',
          `Invalid host file path for sandbox input: ${relPath}`,
          { relPath },
        );
      }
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

    const binaryOutputPaths: string[] = [];
    const seenBinaryOutputs = new Set<string>();
    if (req.binaryOutputFilePaths) {
      if (req.binaryOutputFilePaths.length > MAX_BINARY_OUTPUT_FILES) {
        throw new OpcError(
          'VALIDATION_ERROR',
          `Sandbox binaryOutputFilePaths exceeds maximum of ${MAX_BINARY_OUTPUT_FILES} files`,
          { count: req.binaryOutputFilePaths.length, max: MAX_BINARY_OUTPUT_FILES },
        );
      }
      for (const relPath of req.binaryOutputFilePaths) {
        validateRelativeSandboxPath(relPath, 'output');
        if (!seenBinaryOutputs.has(relPath)) {
          seenBinaryOutputs.add(relPath);
          binaryOutputPaths.push(relPath);
        }
      }
    }

    const enableOutputWatchdog =
      binaryOutputPaths.length > 0 ||
      req.maxTotalOutputBytes !== undefined ||
      req.maxTotalOutputFiles !== undefined;

    const envFlags: string[] = [];
    let hasExplicitHomeEnv = false;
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
        if (key === 'HOME') {
          hasExplicitHomeEnv = true;
        }
        envFlags.push('-e', `${key}=${value}`);
      }
    }

    return {
      runId: req.runId,
      image,
      command: req.command,
      inputEntries,
      inputHostEntries,
      outputPaths,
      binaryOutputPaths,
      envFlags,
      hasExplicitHomeEnv,
      timeoutMs: req.timeoutMs,
      memoryMb,
      cpus,
      pidsLimit,
      tmpfsSizeMb,
      maxStagedInputBytes,
      maxBinaryOutputBytes,
      maxTotalOutputBytes,
      maxTotalOutputFiles,
      enableOutputWatchdog,
    };
  }

  private async executeDockerRun(
    dockerArgs: readonly string[],
    containerName: string,
    runId: string,
    timeoutMs: number,
    hostEnv: NodeJS.ProcessEnv,
    signal?: AbortSignal,
    outputWatchdog?: {
      readonly realOutputDir: string;
      readonly maxTotalOutputBytes: number;
      readonly maxTotalOutputFiles: number;
    },
  ): Promise<{
    readonly exitCode: number | null;
    readonly stdout: string;
    readonly stderr: string;
    readonly timedOut: boolean;
    readonly aborted: boolean;
    readonly outputQuotaExceeded: boolean;
    readonly outputQuotaBytes?: number;
    readonly outputQuotaFiles?: number;
    readonly outputInspectionFailed: boolean;
    readonly outputInspectionErrorCode?: string;
  }> {
    if (signal?.aborted) {
      return {
        exitCode: null,
        stdout: '',
        stderr: '',
        timedOut: false,
        aborted: true,
        outputQuotaExceeded: false,
        outputInspectionFailed: false,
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
      let outputQuotaExceeded = false;
      let outputQuotaBytes: number | undefined;
      let outputQuotaFiles: number | undefined;
      let outputInspectionFailed = false;
      let outputInspectionErrorCode: string | undefined;
      let consecutiveWatchdogErrors = 0;
      let settled = false;
      let killGraceTimer: NodeJS.Timeout | undefined;
      let watchdogTimer: NodeJS.Timeout | undefined;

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

      const scheduleWatchdogPoll = (): void => {
        if (
          outputWatchdog === undefined ||
          settled ||
          outputQuotaExceeded ||
          outputInspectionFailed
        ) {
          return;
        }
        watchdogTimer = setTimeout(() => {
          watchdogTimer = undefined;
          if (settled || outputQuotaExceeded || outputInspectionFailed) {
            return;
          }
          void scanDirectoryUsage(
            outputWatchdog.realOutputDir,
            outputWatchdog.maxTotalOutputBytes,
            outputWatchdog.maxTotalOutputFiles,
          )
            .then((usage) => {
              if (settled || outputQuotaExceeded || outputInspectionFailed) {
                return;
              }
              consecutiveWatchdogErrors = 0;
              if (usage.exceeded) {
                outputQuotaExceeded = true;
                outputQuotaBytes = usage.totalBytes;
                outputQuotaFiles = usage.fileCount;
                terminateContainer();
                return;
              }
              scheduleWatchdogPoll();
            })
            .catch((error: unknown) => {
              if (settled || outputQuotaExceeded || outputInspectionFailed) {
                return;
              }
              const code = isErrnoException(error) ? error.code : undefined;
              consecutiveWatchdogErrors += 1;
              // Permission denials (EACCES/EPERM) or repeated scan failures fail closed
              // so a container cannot bypass live output quotas by making /output unreadable.
              if (code === 'EACCES' || code === 'EPERM' || consecutiveWatchdogErrors >= 2) {
                outputInspectionFailed = true;
                outputInspectionErrorCode = code ?? 'SCAN_FAILED';
                terminateContainer();
                return;
              }
              scheduleWatchdogPoll();
            });
        }, OUTPUT_WATCHDOG_INTERVAL_MS);
        watchdogTimer.unref();
      };

      if (outputWatchdog !== undefined) {
        scheduleWatchdogPoll();
      }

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
        if (watchdogTimer) {
          clearTimeout(watchdogTimer);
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
          outputQuotaExceeded,
          ...(outputQuotaBytes !== undefined ? { outputQuotaBytes } : {}),
          ...(outputQuotaFiles !== undefined ? { outputQuotaFiles } : {}),
          outputInspectionFailed,
          ...(outputInspectionErrorCode !== undefined ? { outputInspectionErrorCode } : {}),
        });
      });
    });
  }
}
