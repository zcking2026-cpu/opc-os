import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { CapabilitySupport, CodingRuntimeCapabilities } from '../ports/coding-runtime-port.js';
import type { CodingCliProbeEntry, CodingCliProbeResult } from './types.js';

const execFileAsync = promisify(execFile);
const DEFAULT_CODEX_SANDBOX_IMAGE = 'opc-local/codex:0.172.0-linux-x64';

interface CommandRunOutput {
  readonly ok: boolean;
  readonly stdout: string;
  readonly stderr: string;
  readonly errorCode?: string;
}

async function runCliCommand(
  binary: string,
  args: readonly string[],
  timeoutMs = 5_000,
): Promise<CommandRunOutput> {
  try {
    const { stdout, stderr } = await execFileAsync(binary, [...args], {
      timeout: timeoutMs,
      windowsHide: true,
    });
    return { ok: true, stdout: stdout.trim(), stderr: stderr.trim() };
  } catch (error: unknown) {
    const err = error as NodeJS.ErrnoException & { stdout?: string; stderr?: string };
    return {
      ok: false,
      stdout: typeof err.stdout === 'string' ? err.stdout.trim() : '',
      stderr: typeof err.stderr === 'string' ? err.stderr.trim() : err.message,
      ...(typeof err.code === 'string' ? { errorCode: err.code } : {}),
    };
  }
}

async function locateExecutable(name: string): Promise<string | undefined> {
  const locator = process.platform === 'win32' ? 'where.exe' : 'which';
  const result = await runCliCommand(locator, [name]);
  if (!result.ok || result.stdout.length === 0) {
    return undefined;
  }
  const firstLine = result.stdout.split(/\r?\n/)[0]?.trim();
  return firstLine && firstLine.length > 0 ? firstLine : undefined;
}

async function runLocatedBinary(
  executablePath: string,
  args: readonly string[],
): Promise<CommandRunOutput> {
  if (process.platform === 'win32' && /\.(cmd|bat)$/i.test(executablePath)) {
    return await runCliCommand('cmd.exe', ['/d', '/s', '/c', executablePath, ...args]);
  }
  return await runCliCommand(executablePath, args);
}

async function probeGitWorktree(repoRoot: string): Promise<{
  readonly gitVersion: string;
  readonly worktreeSupport: CapabilitySupport;
}> {
  const versionRes = await runCliCommand('git', ['--version']);
  const gitVersion = versionRes.ok && versionRes.stdout.length > 0 ? versionRes.stdout : 'unavailable';

  const worktreeRes = await runCliCommand('git', ['-C', repoRoot, 'worktree', 'list', '--porcelain']);
  const worktreeSupport: CapabilitySupport =
    worktreeRes.ok && worktreeRes.stdout.includes('worktree ') ? 'supported' : 'unsupported';

  return { gitVersion, worktreeSupport };
}

function buildUninstalledCapabilities(runtimeId: string): CodingRuntimeCapabilities {
  return {
    runtimeId,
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
  };
}

async function probeDockerCodexFallback(): Promise<CodingCliProbeEntry | undefined> {
  if (process.env.OPC_DISABLE_DOCKER === '1') {
    return undefined;
  }

  const image = (process.env.OPC_CODEX_SANDBOX_IMAGE ?? '').trim() || DEFAULT_CODEX_SANDBOX_IMAGE;
  const inspectResult = await runCliCommand('docker', ['image', 'inspect', image]);
  if (!inspectResult.ok) {
    return undefined;
  }

  const versionResult = await runCliCommand(
    'docker',
    ['run', '--rm', '--network=none', '--read-only', '--entrypoint', 'codex', image, '--version'],
    8_000,
  );
  if (!versionResult.ok) {
    return undefined;
  }

  const version = versionResult.stdout || versionResult.stderr || 'unknown';
  return {
    cli: 'codex',
    availability: 'supported',
    version,
    executablePath: `docker:${image}`,
    detail: `${version} (docker image ${image}; host PATH not_installed)`,
    capabilities: {
      runtimeId: 'codex',
      runtimeVersion: version,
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
  };
}

async function probeSingleCodingCli(
  cli: 'codex' | 'claude',
  gitWorktreeSupport: CapabilitySupport,
): Promise<CodingCliProbeEntry> {
  const executablePath = await locateExecutable(cli);
  if (!executablePath) {
    if (cli === 'codex') {
      const dockerFallback = await probeDockerCodexFallback();
      if (dockerFallback) {
        return dockerFallback;
      }
    }
    return {
      cli,
      availability: 'not_installed',
      detail: `${cli} binary not found on PATH`,
      capabilities: buildUninstalledCapabilities(cli),
    };
  }

  const versionResult = await runLocatedBinary(executablePath, ['--version']);
  if (!versionResult.ok) {
    return {
      cli,
      availability: 'unsupported',
      executablePath,
      detail: `Located at ${executablePath}, but --version failed: ${versionResult.stderr}`,
      capabilities: buildUninstalledCapabilities(cli),
    };
  }

  const version = versionResult.stdout || versionResult.stderr || 'unknown';
  const helpResult = await runLocatedBinary(executablePath, ['--help']);
  const helpText = `${helpResult.stdout}\n${helpResult.stderr}`.toLowerCase();

  const capabilities: CodingRuntimeCapabilities = {
    runtimeId: cli,
    runtimeVersion: version,
    lifecycle: {
      start: 'supported',
      status: 'unknown',
      events: helpText.includes('--json') || helpText.includes('stream-json') ? 'supported' : 'unknown',
      checkpoint: 'unknown',
      resume: helpText.includes('resume') ? 'supported' : 'unknown',
      cancel: 'supported',
      artifacts: gitWorktreeSupport,
      usage: 'unknown',
      health: 'supported',
      cleanup: 'supported',
    },
  };

  return {
    cli,
    availability: 'supported',
    version,
    executablePath,
    detail: `${version} (${executablePath})`,
    capabilities,
  };
}

/**
 * Probes local coding CLI availability (`codex`, `claude`) and `git worktree` support
 * without invoking any paid model endpoints.
 */
export async function runCodingCliProbe(
  repoRoot: string = process.cwd(),
): Promise<CodingCliProbeResult> {
  const startedAt = Date.now();
  const gitInfo = await probeGitWorktree(repoRoot);
  const runtimes = await Promise.all([
    probeSingleCodingCli('codex', gitInfo.worktreeSupport),
    probeSingleCodingCli('claude', gitInfo.worktreeSupport),
  ]);

  return {
    status: gitInfo.worktreeSupport === 'supported' ? 'PASSED' : 'FAILED',
    gitVersion: gitInfo.gitVersion,
    gitWorktreeSupported: gitInfo.worktreeSupport,
    runtimes,
    durationMs: Date.now() - startedAt,
  };
}
