import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { arch, platform, release } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { OpcError } from '@opc/shared';
import { runCodingCliProbe } from './coding-cli-probe.js';
import { runModelProbe } from './model-probe.js';
import { runSandboxProbe } from './sandbox-probe.js';
import type {
  HostEnvironmentInfo,
  LiveCodexProbeEvidence,
  Phase0ProbeOptions,
  Phase0ProbeReport,
} from './types.js';

const execFileAsync = promisify(execFile);

async function queryCommandOutput(
  binary: string,
  args: readonly string[],
  timeoutMs = 5_000,
): Promise<string | undefined> {
  try {
    const { stdout } = await execFileAsync(binary, [...args], {
      timeout: timeoutMs,
      windowsHide: true,
    });
    const trimmed = stdout.trim();
    return trimmed.length > 0 ? trimmed : undefined;
  } catch {
    return undefined;
  }
}

function resolveRepoRoot(startDir: string = process.cwd()): string {
  let cursor = resolve(startDir);
  for (let depth = 0; depth < 6; depth += 1) {
    if (existsSync(join(cursor, 'pnpm-workspace.yaml'))) {
      return cursor;
    }
    const parent = dirname(cursor);
    if (parent === cursor) {
      break;
    }
    cursor = parent;
  }
  return resolve(startDir);
}

async function detectPnpmVersion(): Promise<string> {
  const direct = await queryCommandOutput('pnpm', ['--version']);
  if (direct) {
    return direct;
  }
  if (process.platform === 'win32' && process.env.LOCALAPPDATA) {
    const localPnpm = join(process.env.LOCALAPPDATA, 'pnpm', 'pnpm.exe');
    if (existsSync(localPnpm)) {
      const fromLocalAppData = await queryCommandOutput(localPnpm, ['--version']);
      if (fromLocalAppData) {
        return fromLocalAppData;
      }
    }
  }
  return 'unavailable';
}

async function collectHostEnvironment(): Promise<HostEnvironmentInfo> {
  const [pnpmVersion, dockerVersion, postgresVersion, pgvectorVersion] = await Promise.all([
    detectPnpmVersion(),
    queryCommandOutput('docker', ['--version']),
    queryCommandOutput('docker', [
      'exec',
      'opc-postgres',
      'psql',
      '-U',
      'opc',
      '-d',
      'opc_dev',
      '-tAc',
      'SELECT version();',
    ]),
    queryCommandOutput('docker', [
      'exec',
      'opc-postgres',
      'psql',
      '-U',
      'opc',
      '-d',
      'opc_dev',
      '-tAc',
      "SELECT COALESCE(installed_version, default_version) FROM pg_available_extensions WHERE name = 'vector';",
    ]),
  ]);

  return {
    osPlatform: platform(),
    osRelease: release(),
    osArch: arch(),
    nodeVersion: process.version,
    pnpmVersion,
    dockerVersion: dockerVersion ?? 'unavailable',
    postgresVersion: postgresVersion ?? 'unavailable (opc-postgres container not running)',
    pgvectorVersion: pgvectorVersion ?? 'unavailable',
    sandboxImage: (process.env.OPC_SANDBOX_IMAGE ?? '').trim() || 'python:3.11-alpine',
  };
}

/**
 * Formats a `Phase0ProbeReport` into the empirical Markdown evidence report.
 */
export function formatPhase0ProbeReportMarkdown(report: Phase0ProbeReport): string {
  const lines: string[] = [
    '# Phase 0 Probe Evidence Report',
    '',
    `Generated at: \`${report.generatedAt}\``,
    '',
    '## 1. Host & Toolchain Environment',
    '',
    '| Component | Observed Value |',
    '|---|---|',
    `| Host OS | \`${report.host.osPlatform} ${report.host.osRelease} (${report.host.osArch})\` |`,
    `| Node.js | \`${report.host.nodeVersion}\` |`,
    `| pnpm | \`${report.host.pnpmVersion}\` |`,
    `| Docker | \`${report.host.dockerVersion}\` |`,
    `| PostgreSQL | \`${report.host.postgresVersion}\` |`,
    `| pgvector | \`${report.host.pgvectorVersion}\` |`,
    `| Sandbox Image | \`${report.host.sandboxImage}\` |`,
    '',
    '## 2. Sandbox Security & Isolation Probe (`DockerSandboxRunner`)',
    '',
    `- **Status:** \`${report.sandbox.status}\``,
    `- **Image:** \`${report.sandbox.image}\``,
    `- **Total Duration:** \`${report.sandbox.totalDurationMs} ms\``,
    `- **Orphan Managed Containers Remaining:** \`${report.sandbox.orphanContainersRemaining}\``,
    '',
    '| Check ID | Control | Result | Duration | Observed Detail |',
    '|---|---|---|---|---|',
  ];

  for (const check of report.sandbox.checks) {
    lines.push(
      `| \`${check.id}\` | ${check.name} | \`${check.passed ? 'PASS' : 'FAIL'}\` | \`${check.durationMs} ms\` | ${check.detail} |`,
    );
  }

  lines.push(
    '',
    '## 3. Coding CLI & Git Worktree Probe',
    '',
    `- **Status:** \`${report.codingCli.status}\``,
    `- **Git Version:** \`${report.codingCli.gitVersion}\``,
    `- **Git Worktree Support:** \`${report.codingCli.gitWorktreeSupported}\``,
    `- **Probe Duration:** \`${report.codingCli.durationMs} ms\``,
    '',
    '### CLI Availability Matrix',
    '',
    '| CLI | Availability | Version | Detail |',
    '|---|---|---|---|',
  );

  for (const runtime of report.codingCli.runtimes) {
    lines.push(
      `| \`${runtime.cli}\` | \`${runtime.availability}\` | \`${runtime.version ?? 'n/a'}\` | ${runtime.detail} |`,
    );
  }

  lines.push(
    '',
    '### CodingRuntimePort Lifecycle Capability Matrix',
    '',
    '| CLI | start | status | events | checkpoint | resume | cancel | artifacts | usage | health | cleanup |',
    '|---|---|---|---|---|---|---|---|---|---|---|',
  );

  for (const runtime of report.codingCli.runtimes) {
    const lc = runtime.capabilities.lifecycle;
    lines.push(
      `| \`${runtime.cli}\` | \`${lc.start}\` | \`${lc.status}\` | \`${lc.events}\` | \`${lc.checkpoint}\` | \`${lc.resume}\` | \`${lc.cancel}\` | \`${lc.artifacts}\` | \`${lc.usage}\` | \`${lc.health}\` | \`${lc.cleanup}\` |`,
    );
  }

  for (const runtime of report.codingCli.runtimes) {
    const live = runtime.liveCodexProbe;
    if (!live) {
      continue;
    }
    lines.push(
      '',
      '### Controlled Live Codex Probe Evidence (`BLK-E04` / `Q-04`)',
      '',
      `- **Probe Session ID:** \`${live.probeSessionId}\``,
      `- **Executed At (UTC):** \`${live.executedAt}\``,
      `- **Duration:** \`${live.durationMs} ms\``,
      `- **Image:** \`${live.image}\``,
      `- **Pinned Image Digest:** \`${live.imageDigest}\``,
      `- **Codex Version:** \`${live.codexVersion}\``,
      `- **Model / Host Proxy Target:** \`${live.model}\` via \`${live.upstreamBaseUrl}\` (credentials strictly host-side)`,
      `- **Budget Caps:** session=\`${live.sessionBudgetMicroUsd} micro-USD\`, sub-probe=\`${live.subProbeBudgetMicroUsd} micro-USD\`, maxRequests=\`${live.maxRequests}\``,
      `- **Isolation Proof (\`--internal\` no-internet + single-endpoint proxy):** \`${live.isolationVerified ? 'PASS' : 'FAIL'}\` (\`${live.isolationDetail}\`)`,
      `- **Metered Proxy Totals:** requests=\`${live.totalRequests}\` (paid=\`${live.paidRequests}\`), inputTokens=\`${live.totalInputTokens}\`, outputTokens=\`${live.totalOutputTokens}\`, settledMicroUsd=\`${live.settledMicroUsd}\`, worstCaseHeldMicroUsd=\`${live.worstCaseHeldMicroUsd}\`, observedOverrunMicroUsd=\`${live.observedOverrunMicroUsd ?? '0'}\`, billingUnresolved=\`${String(live.billingUnresolved)}\``,
      `- **Post-Run Cleanup:** orphanContainersRemaining=\`${live.orphanContainersRemaining}\`, leakedTempDirs=\`${live.leakedTempDirs}\``,
      `- **Conclusive Closure Check (\`0\` remaining \`unknown\`):** \`${live.conclusiveZeroUnknown ? 'CONCLUSIVE (0 unknown)' : `INCONCLUSIVE (${live.unresolvedCapabilities.join(', ')})`}\``,
      '',
      '| Capability | Classification | Sub-Probe | Empirical Evidence |',
      '|---|---|---|---|',
    );
    for (const row of live.capabilitiesDetail) {
      lines.push(
        `| \`${row.capability}\` | \`${row.classification}\` | \`${row.subProbeId}\` | ${row.detail.replace(/\|/g, '\\|')} |`,
      );
    }
    lines.push(
      '',
      '| Sub-Probe | Requests (Paid) | Input Tokens | Output Tokens | Settled (micro-USD) | Worst-Case Held | Observed Overrun (micro-USD) | Billing Unresolved |',
      '|---|---|---|---|---|---|---|---|',
    );
    for (const sp of live.subProbes) {
      lines.push(
        `| \`${sp.subProbeId}\` | \`${sp.requestCount} (${sp.paidRequestCount})\` | \`${sp.inputTokens}\` | \`${sp.outputTokens}\` | \`${sp.settledMicroUsd}\` | \`${sp.worstCaseHeldMicroUsd}\` | \`${sp.observedOverrunMicroUsd ?? '0'}\` | \`${String(sp.billingUnresolved)}\` |`,
      );
    }
  }

  lines.push(
    '',
    '## 4. Model Gateway Probe',
    '',
    `- **Status:** \`${report.model.status}\``,
    `- **Provider:** \`${report.model.provider}\``,
    `- **Model:** \`${report.model.model}\``,
    `- **Base URL:** \`${report.model.baseUrl}\``,
    `- **Live Opt-In (\`OPC_PROBE_ALLOW_LIVE_MODEL=1\`):** \`${report.model.allowLiveFlagSet}\``,
    `- **Credentials Configured:** \`${report.model.credentialsPresent}\``,
    `- **Duration:** \`${report.model.durationMs} ms\``,
    `- **Reason:** ${report.model.reason}`,
  );

  if (report.model.inputTokens !== undefined || report.model.outputTokens !== undefined) {
    lines.push(
      `- **Usage:** inputTokens=\`${String(report.model.inputTokens ?? 'n/a')}\`, outputTokens=\`${String(report.model.outputTokens ?? 'n/a')}\``,
    );
  }
  if (report.model.responsePreview !== undefined) {
    lines.push(`- **Response Preview:** \`${report.model.responsePreview}\``);
  }

  lines.push('');
  return lines.join('\n');
}

/**
 * Runs all Phase 0 probes (host versions, Docker sandbox security checks,
 * coding CLI/worktree capabilities, and model gateway check) and writes
 * `docs/evidence/phase-0-probe-report.md` unless `writeReport: false`.
 */
export async function runAllPhase0Probes(
  options: Phase0ProbeOptions = {},
): Promise<Phase0ProbeReport> {
  const repoRoot = resolveRepoRoot();
  const reportMarkdownPath =
    options.reportPath ?? join(repoRoot, 'docs', 'evidence', 'phase-0-probe-report.md');

  const modelOptions =
    options.allowLivePaidModel !== undefined
      ? { allowLivePaidModel: options.allowLivePaidModel }
      : undefined;
  const liveCodexOptions =
    options.allowLiveCodex !== undefined
      ? { allowLiveCodex: options.allowLiveCodex }
      : undefined;

  const [host, sandbox, codingCli, model] = await Promise.all([
    collectHostEnvironment(),
    runSandboxProbe(),
    runCodingCliProbe(repoRoot, liveCodexOptions),
    runModelProbe(modelOptions),
  ]);

  const report: Phase0ProbeReport = {
    generatedAt: new Date().toISOString(),
    host,
    sandbox,
    model,
    codingCli,
    reportMarkdownPath,
  };

  if (options.writeReport !== false) {
    await mkdir(dirname(reportMarkdownPath), { recursive: true });
    await writeFile(reportMarkdownPath, formatPhase0ProbeReportMarkdown(report), 'utf8');
  }

  return report;
}

function isMainModule(): boolean {
  const entry = process.argv[1];
  if (typeof entry !== 'string' || entry.length === 0) {
    return false;
  }
  const currentFile = resolve(fileURLToPath(import.meta.url));
  const entryFile = resolve(entry);
  return process.platform === 'win32'
    ? currentFile.toLowerCase() === entryFile.toLowerCase()
    : currentFile === entryFile;
}

export function resolveCliReportPath(
  argv: readonly string[] = process.argv.slice(2),
  env: Readonly<Record<string, string | undefined>> = process.env,
): string | undefined {
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i] ?? '';
    if (arg.startsWith('--report-path=')) {
      const val = arg.slice('--report-path='.length).trim();
      if (val.length === 0) {
        throw new OpcError(
          'VALIDATION_ERROR',
          'CLI flag --report-path requires a non-empty file path.',
        );
      }
      return val;
    }
    if (arg === '--report-path') {
      const next = i + 1 < argv.length ? (argv[i + 1] ?? '').trim() : '';
      if (next.length === 0 || next.startsWith('--')) {
        throw new OpcError(
          'VALIDATION_ERROR',
          'CLI flag --report-path requires a non-empty file path.',
        );
      }
      return next;
    }
  }
  const rawEnvPath = env['OPC_PHASE0_REPORT_PATH'];
  if (rawEnvPath !== undefined) {
    const trimmed = rawEnvPath.trim();
    if (trimmed.length === 0) {
      throw new OpcError(
        'VALIDATION_ERROR',
        'OPC_PHASE0_REPORT_PATH must be a non-empty file path when set.',
      );
    }
    return trimmed;
  }
  return undefined;
}

export interface Phase0CliSummary {
  readonly generatedAt: string;
  readonly sandboxStatus: Phase0ProbeReport['sandbox']['status'];
  readonly sandboxOrphans: number;
  readonly codingCliStatus: Phase0ProbeReport['codingCli']['status'];
  readonly gitWorktreeSupported: Phase0ProbeReport['codingCli']['gitWorktreeSupported'];
  readonly modelStatus: Phase0ProbeReport['model']['status'];
  readonly reportMarkdownPath: string;
  readonly liveCodexConclusiveZeroUnknown?: boolean;
  readonly liveCodexUnresolvedCapabilities?: LiveCodexProbeEvidence['unresolvedCapabilities'];
  readonly liveCodexBillingUnresolved?: boolean;
  readonly liveCodexObservedOverrunMicroUsd?: string;
}

export function buildPhase0CliSummary(report: Phase0ProbeReport): Phase0CliSummary {
  const codexLive = report.codingCli.runtimes.find((r) => r.cli === 'codex')?.liveCodexProbe;
  return {
    generatedAt: report.generatedAt,
    sandboxStatus: report.sandbox.status,
    sandboxOrphans: report.sandbox.orphanContainersRemaining,
    codingCliStatus: report.codingCli.status,
    gitWorktreeSupported: report.codingCli.gitWorktreeSupported,
    modelStatus: report.model.status,
    reportMarkdownPath: report.reportMarkdownPath,
    ...(codexLive !== undefined
      ? {
          liveCodexConclusiveZeroUnknown: codexLive.conclusiveZeroUnknown,
          liveCodexUnresolvedCapabilities: codexLive.unresolvedCapabilities,
          liveCodexBillingUnresolved: codexLive.billingUnresolved,
          ...(codexLive.observedOverrunMicroUsd !== undefined &&
          codexLive.observedOverrunMicroUsd !== '0'
            ? { liveCodexObservedOverrunMicroUsd: codexLive.observedOverrunMicroUsd }
            : {}),
        }
      : {}),
  };
}

if (isMainModule()) {
  const cliReportPath = resolveCliReportPath();
  const report = await runAllPhase0Probes(
    cliReportPath !== undefined ? { reportPath: cliReportPath } : {},
  );
  console.log(JSON.stringify(buildPhase0CliSummary(report), null, 2));

  if (
    report.sandbox.status !== 'PASSED' ||
    report.codingCli.status !== 'PASSED' ||
    report.model.status === 'FAILED'
  ) {
    process.exitCode = 1;
  }
}
