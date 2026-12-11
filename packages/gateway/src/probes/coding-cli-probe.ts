import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { CapabilitySupport, CodingRuntimeCapabilities } from '../ports/coding-runtime-port.js';
export interface CodingCliProbeDeps {
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly locateExecutableFn?: (name: string) => Promise<string | undefined>;
  readonly runLiveCodexProbeFn?: typeof runLiveCodexProbe;
}

import {
  DEFAULT_CODEX_SANDBOX_IMAGE,
  resolveLiveCodexProbeConfig,
  runLiveCodexProbe,
  type LiveCodexProbeOptions,
} from './codex-live-probe.js';
import type { CodingCliProbeEntry, CodingCliProbeResult } from './types.js';

const execFileAsync = promisify(execFile);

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

async function probeDockerCodexFallback(
  env: Readonly<Record<string, string | undefined>> = process.env,
): Promise<CodingCliProbeEntry | undefined> {
  if ((env['OPC_DISABLE_DOCKER'] ?? process.env.OPC_DISABLE_DOCKER) === '1') {
    return undefined;
  }

  const image = (env['OPC_CODEX_SANDBOX_IMAGE'] ?? '').trim() || DEFAULT_CODEX_SANDBOX_IMAGE;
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

async function probeDockerCodexLive(
  image: string,
  liveCodexOptions: LiveCodexProbeOptions | undefined,
  env: Readonly<Record<string, string | undefined>>,
  deps?: CodingCliProbeDeps,
): Promise<{ readonly entry: CodingCliProbeEntry; readonly failed: boolean }> {
  if ((env['OPC_DISABLE_DOCKER'] ?? process.env.OPC_DISABLE_DOCKER) === '1') {
    return {
      failed: true,
      entry: {
        cli: 'codex',
        availability: 'unsupported',
        liveProbeFailed: true,
        detail:
          'Live Codex probe requested (OPC_PROBE_ALLOW_LIVE_CODEX=1) but Docker is disabled via OPC_DISABLE_DOCKER=1.',
        capabilities: buildUninstalledCapabilities('codex'),
      },
    };
  }

  const runLiveFn = deps?.runLiveCodexProbeFn ?? runLiveCodexProbe;
  try {
    const liveProbe = await runLiveFn(
      {
        ...liveCodexOptions,
        image,
      },
      env,
    );

    if (!liveProbe.executed || !liveProbe.lifecycle || !liveProbe.evidence) {
      return {
        failed: true,
        entry: {
          cli: 'codex',
          availability: 'unsupported',
          liveProbeFailed: true,
          detail:
            'Live Codex probe requested (OPC_PROBE_ALLOW_LIVE_CODEX=1) but live Docker probe did not execute.',
          capabilities: buildUninstalledCapabilities('codex'),
        },
      };
    }

    const version = liveProbe.version ?? 'unknown';
    const isolationFailed = !liveProbe.evidence.isolationVerified;
    const healthFailed = liveProbe.lifecycle.health !== 'supported';
    const launchFailed = liveProbe.evidence.coreLaunchFailed === true;
    const failed = isolationFailed || healthFailed || launchFailed;
    const failureReasons: string[] = [];
    if (isolationFailed) {
      failureReasons.push(
        `container isolation preflight failed (${liveProbe.evidence.isolationDetail})`,
      );
    }
    if (healthFailed) {
      failureReasons.push(`Codex health check reported "${liveProbe.lifecycle.health}"`);
    }
    if (launchFailed) {
      failureReasons.push(
        liveProbe.evidence.launchFailureDetail ??
          'SP-1 hardened container launch failed before Codex execution',
      );
    }
    return {
      failed,
      entry: {
        cli: 'codex',
        availability: failed ? 'unsupported' : 'supported',
        ...(failed ? { liveProbeFailed: true } : {}),
        version,
        executablePath: `docker:${image}`,
        detail: failed
          ? `Live Codex probe requested (OPC_PROBE_ALLOW_LIVE_CODEX=1) but ${failureReasons.join(' and ')}.`
          : `${version} (docker image ${image}; digest ${liveProbe.evidence.imageDigest}; live BLK-E04 probe ${liveProbe.evidence.probeSessionId})`,
        capabilities: {
          runtimeId: 'codex',
          runtimeVersion: version,
          lifecycle: liveProbe.lifecycle,
        },
        liveCodexProbe: liveProbe.evidence,
      },
    };
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    return {
      failed: true,
      entry: {
        cli: 'codex',
        availability: 'unsupported',
        liveProbeFailed: true,
        detail: `Live Codex probe requested (OPC_PROBE_ALLOW_LIVE_CODEX=1) but Docker live probe failed: ${message}`,
        capabilities: buildUninstalledCapabilities('codex'),
      },
    };
  }
}

async function probeSingleCodingCli(
  cli: 'codex' | 'claude',
  gitWorktreeSupport: CapabilitySupport,
  liveCodexOptions?: LiveCodexProbeOptions,
  deps?: CodingCliProbeDeps,
): Promise<{ readonly entry: CodingCliProbeEntry; readonly liveProbeFailed: boolean }> {
  const env = deps?.env ?? process.env;
  if (cli === 'codex') {
    try {
      const resolved = resolveLiveCodexProbeConfig(liveCodexOptions, env);
      if (resolved.enabled) {
        const liveResult = await probeDockerCodexLive(resolved.image, liveCodexOptions, env, deps);
        return { entry: liveResult.entry, liveProbeFailed: liveResult.failed };
      }
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      return {
        liveProbeFailed: true,
        entry: {
          cli: 'codex',
          availability: 'unsupported',
          liveProbeFailed: true,
          detail: `Live Codex probe requested (OPC_PROBE_ALLOW_LIVE_CODEX=1) but configuration failed: ${message}`,
          capabilities: buildUninstalledCapabilities('codex'),
        },
      };
    }
  }

  const locateFn = deps?.locateExecutableFn ?? locateExecutable;
  const executablePath = await locateFn(cli);
  if (!executablePath) {
    if (cli === 'codex') {
      const dockerFallback = await probeDockerCodexFallback(env);
      if (dockerFallback) {
        return { entry: dockerFallback, liveProbeFailed: false };
      }
    }
    return {
      liveProbeFailed: false,
      entry: {
        cli,
        availability: 'not_installed',
        detail: `${cli} binary not found on PATH`,
        capabilities: buildUninstalledCapabilities(cli),
      },
    };
  }

  const versionResult = await runLocatedBinary(executablePath, ['--version']);
  if (!versionResult.ok) {
    return {
      liveProbeFailed: false,
      entry: {
        cli,
        availability: 'unsupported',
        executablePath,
        detail: `Located at ${executablePath}, but --version failed: ${versionResult.stderr}`,
        capabilities: buildUninstalledCapabilities(cli),
      },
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
    liveProbeFailed: false,
    entry: {
      cli,
      availability: 'supported',
      version,
      executablePath,
      detail: `${version} (${executablePath})`,
      capabilities,
    },
  };
}

/**
 * Probes local coding CLI availability (`codex`, `claude`) and `git worktree` support
 * without invoking any paid model endpoints unless `OPC_PROBE_ALLOW_LIVE_CODEX=1`
 * (and explicit endpoint, credentials, and budget caps) is opted in.
 */
export async function runCodingCliProbe(
  repoRoot: string = process.cwd(),
  liveCodexOptions?: LiveCodexProbeOptions,
  deps?: CodingCliProbeDeps,
): Promise<CodingCliProbeResult> {
  const startedAt = Date.now();
  const gitInfo = await probeGitWorktree(repoRoot);
  const [codexOutcome, claudeOutcome] = await Promise.all([
    probeSingleCodingCli('codex', gitInfo.worktreeSupport, liveCodexOptions, deps),
    probeSingleCodingCli('claude', gitInfo.worktreeSupport, undefined, deps),
  ]);

  return {
    status:
      gitInfo.worktreeSupport === 'supported' &&
      !codexOutcome.liveProbeFailed &&
      !claudeOutcome.liveProbeFailed
        ? 'PASSED'
        : 'FAILED',
    gitVersion: gitInfo.gitVersion,
    gitWorktreeSupported: gitInfo.worktreeSupport,
    runtimes: [codexOutcome.entry, claudeOutcome.entry],
    durationMs: Date.now() - startedAt,
  };
}
