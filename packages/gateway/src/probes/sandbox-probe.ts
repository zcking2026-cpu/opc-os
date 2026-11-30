import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { promisify } from 'node:util';
import { OpcError } from '@opc/shared';
import type { SandboxRunnerPort } from '../ports/sandbox-port.js';
import { DockerSandboxRunner } from '../sandbox/docker-sandbox.js';
import type { SandboxCheckResult, SandboxProbeResult } from './types.js';

const execFileAsync = promisify(execFile);

async function runCheck(
  id: string,
  name: string,
  fn: () => Promise<{ readonly passed: boolean; readonly detail: string }>,
): Promise<SandboxCheckResult> {
  const startedAt = Date.now();
  try {
    const outcome = await fn();
    return {
      id,
      name,
      passed: outcome.passed,
      durationMs: Date.now() - startedAt,
      detail: outcome.detail,
    };
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : String(error);
    return {
      id,
      name,
      passed: false,
      durationMs: Date.now() - startedAt,
      detail: `Unexpected error: ${message}`,
    };
  }
}

async function countManagedProbeContainers(batchPrefix: string): Promise<number> {
  try {
    const { stdout } = await execFileAsync(
      'docker',
      ['ps', '-a', '--filter', 'label=opc.managed=true', '--format', '{{.Names}}'],
      { timeout: 5_000, windowsHide: true },
    );
    const lines = stdout
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.length > 0 && line.includes(batchPrefix));
    return lines.length;
  } catch {
    return -1;
  }
}

/**
 * Executes live Docker security and isolation checks against `DockerSandboxRunner`.
 */
export async function runSandboxProbe(runner?: SandboxRunnerPort): Promise<SandboxProbeResult> {
  const startedAt = Date.now();
  const image = (process.env.OPC_SANDBOX_IMAGE ?? '').trim() || 'python:3.11-alpine';
  const sandbox = runner ?? new DockerSandboxRunner({ defaultImage: image });
  const batchPrefix = `probe-${randomUUID().slice(0, 6)}`;
  const makeRunId = (tag: string): string => `${batchPrefix}-${tag}`;

  const checks: SandboxCheckResult[] = [];

  checks.push(
    await runCheck('benign-exec', 'Benign deduplication execution', async () => {
      const res = await sandbox.run({
        runId: makeRunId('benign'),
        networkMode: 'none',
        timeoutMs: 15_000,
        inputFiles: { 'data.txt': 'alpha\nbeta\nalpha\n' },
        outputFilePaths: ['result.txt'],
        command: [
          'python3',
          '-c',
          "lines = open('/input/data.txt').read().splitlines()\nopen('/output/result.txt', 'w').write('\\n'.join(dict.fromkeys(lines)) + '\\n')",
        ],
      });
      const passed =
        res.exitCode === 0 && !res.timedOut && res.outputs['result.txt'] === 'alpha\nbeta\n';
      return {
        passed,
        detail: passed
          ? 'exitCode=0, exact deduplicated /output/result.txt returned'
          : `exitCode=${String(res.exitCode)}, timedOut=${res.timedOut}`,
      };
    }),
  );

  checks.push(
    await runCheck('secret-non-leakage', 'Host process.env secret non-leakage', async () => {
      const prev = process.env.OPC_PROBE_CANARY_SECRET;
      process.env.OPC_PROBE_CANARY_SECRET = 'PROBE_CANARY_SECRET_777';
      try {
        const res = await sandbox.run({
          runId: makeRunId('secret'),
          networkMode: 'none',
          timeoutMs: 15_000,
          command: [
            'python3',
            '-c',
            'import os; print("\\n".join(f"{k}={v}" for k, v in sorted(os.environ.items())))',
          ],
        });
        const leaked =
          res.stdout.includes('PROBE_CANARY_SECRET_777') ||
          res.stdout.includes('OPC_PROBE_CANARY_SECRET');
        const passed = res.exitCode === 0 && !leaked;
        return {
          passed,
          detail: passed
            ? 'Canary host secret absent from container os.environ'
            : 'Host secret canary detected inside container environment',
        };
      } finally {
        if (prev === undefined) {
          delete process.env.OPC_PROBE_CANARY_SECRET;
        } else {
          process.env.OPC_PROBE_CANARY_SECRET = prev;
        }
      }
    }),
  );

  checks.push(
    await runCheck('network-egress-blocked', 'Outbound network egress blocked (--network=none)', async () => {
      const res = await sandbox.run({
        runId: makeRunId('egress'),
        networkMode: 'none',
        timeoutMs: 15_000,
        command: [
          'python3',
          '-c',
          "import socket, sys\ntry:\n  socket.create_connection(('1.1.1.1', 53), timeout=2)\n  sys.exit(0)\nexcept OSError as e:\n  print(e)\n  sys.exit(42)",
        ],
      });
      const passed = res.exitCode === 42 && !res.timedOut;
      return {
        passed,
        detail: passed
          ? `TCP connect to 1.1.1.1:53 blocked (${res.stdout.trim()})`
          : `Unexpected egress behavior: exitCode=${String(res.exitCode)}`,
      };
    }),
  );

  checks.push(
    await runCheck('read-only-mounts', 'Read-only /input mount and rootfs (/etc)', async () => {
      const res = await sandbox.run({
        runId: makeRunId('ro'),
        networkMode: 'none',
        timeoutMs: 15_000,
        inputFiles: { 'seed.txt': 'ok' },
        command: [
          'python3',
          '-c',
          "import errno, sys\nfor p in ('/input/pwn.txt', '/etc/pwn.txt'):\n  try:\n    open(p, 'w').write('x')\n    sys.exit(0)\n  except OSError as e:\n    print(f'{p}:{errno.errorcode.get(e.errno, e.errno)}')\nsys.exit(43)",
        ],
      });
      const passed =
        res.exitCode === 43 &&
        res.stdout.includes('/input/pwn.txt:EROFS') &&
        res.stdout.includes('/etc/pwn.txt:EROFS');
      return {
        passed,
        detail: passed
          ? '/input/pwn.txt:EROFS, /etc/pwn.txt:EROFS'
          : `Unexpected write result: ${res.stdout.trim()} ${res.stderr.trim()}`,
      };
    }),
  );

  checks.push(
    await runCheck('traversal-and-symlink', 'Path traversal and symlink escape rejection', async () => {
      let traversalRejected = false;
      try {
        await sandbox.run({
          runId: makeRunId('trav'),
          networkMode: 'none',
          timeoutMs: 5_000,
          inputFiles: { '../escape.txt': 'x' },
          command: ['python3', '-c', 'print(1)'],
        });
      } catch (error: unknown) {
        traversalRejected = error instanceof OpcError && error.code === 'VALIDATION_ERROR';
      }

      let symlinkRejected = false;
      try {
        await sandbox.run({
          runId: makeRunId('sym'),
          networkMode: 'none',
          timeoutMs: 15_000,
          outputFilePaths: ['leak.txt'],
          command: ['python3', '-c', "import os; os.symlink('/etc/passwd', '/output/leak.txt')"],
        });
      } catch (error: unknown) {
        symlinkRejected = error instanceof OpcError && error.code === 'VALIDATION_ERROR';
      }

      const passed = traversalRejected && symlinkRejected;
      return {
        passed,
        detail: passed
          ? 'Traversal (../escape.txt) and symlink (/output/leak.txt -> /etc/passwd) rejected with VALIDATION_ERROR'
          : `traversalRejected=${traversalRejected}, symlinkRejected=${symlinkRejected}`,
      };
    }),
  );

  checks.push(
    await runCheck('timeout-cleanup', 'Timeout termination and zero orphan containers', async () => {
      const res = await sandbox.run({
        runId: makeRunId('timeout'),
        networkMode: 'none',
        timeoutMs: 1_500,
        command: ['python3', '-c', 'import time\nwhile True:\n  time.sleep(0.1)'],
      });
      const passed = res.timedOut && res.exitCode === null && res.durationMs < 3_500;
      return {
        passed,
        detail: `timedOut=${res.timedOut}, exitCode=${String(res.exitCode)}, durationMs=${res.durationMs}`,
      };
    }),
  );

  const orphanContainersRemaining = await countManagedProbeContainers(batchPrefix);
  const allPassed = checks.every((check) => check.passed) && orphanContainersRemaining === 0;

  return {
    status: allPassed ? 'PASSED' : 'FAILED',
    image,
    totalDurationMs: Date.now() - startedAt,
    checks,
    orphanContainersRemaining,
  };
}
