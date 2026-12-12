import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { lstat, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { promisify } from 'node:util';
import { describe, expect, it } from 'vitest';
import { DockerSandboxRunner, type SandboxRunnerPort } from '../../packages/gateway/src/index.js';
import { OpcError } from '../../packages/shared/src/index.js';

const execFileAsync = promisify(execFile);

function makeRunId(suffix: string): string {
  return `sbx-${suffix}-${randomUUID().slice(0, 8)}`;
}

async function listContainersByRunId(runId: string): Promise<string> {
  const { stdout } = await execFileAsync('docker', [
    'ps',
    '-a',
    '--filter',
    `label=opc.run_id=${runId}`,
    '--format',
    '{{.ID}} {{.Names}} {{.Status}}',
  ]);
  return stdout.trim();
}

describe('DockerSandboxRunner live security integration tests', () => {
  const runner: SandboxRunnerPort = new DockerSandboxRunner();

  it('1. executes benign deduplication script reading /input/data.txt and writing /output/result.txt', async () => {
    const runId = makeRunId('benign');
    const result = await runner.run({
      runId,
      networkMode: 'none',
      timeoutMs: 15_000,
      inputFiles: {
        'data.txt': 'alpha\nbeta\nalpha\ngamma\nbeta\n',
      },
      outputFilePaths: ['result.txt'],
      command: [
        'python3',
        '-c',
        [
          "with open('/input/data.txt', 'r', encoding='utf-8') as f:",
          '  lines = f.read().splitlines()',
          'deduped = list(dict.fromkeys(lines))',
          "with open('/output/result.txt', 'w', encoding='utf-8') as out:",
          "  out.write('\\n'.join(deduped) + '\\n')",
        ].join('\n'),
      ],
    });

    expect(result.runId).toBe(runId);
    expect(result.timedOut).toBe(false);
    expect(result.exitCode).toBe(0);
    expect(result.outputs['result.txt']).toBe('alpha\nbeta\ngamma\n');
    expect(await listContainersByRunId(runId)).toBe('');
  }, 15_000);

  it('2. does not leak host process.env canary secrets into the container environment', async () => {
    const runId = makeRunId('secret');
    const previousValue = process.env.OPC_HOST_CANARY_SECRET;
    process.env.OPC_HOST_CANARY_SECRET = 'TOP_SECRET_CANARY_999';

    try {
      const result = await runner.run({
        runId,
        networkMode: 'none',
        timeoutMs: 15_000,
        env: {
          OPC_ALLOWED_PARAM: 'public-value-42',
        },
        command: [
          'python3',
          '-c',
          'import os; print("\\n".join(f"{k}={v}" for k, v in sorted(os.environ.items())))',
        ],
      });

      expect(result.timedOut).toBe(false);
      expect(result.exitCode).toBe(0);
      expect(result.stdout).toContain('OPC_ALLOWED_PARAM=public-value-42');
      expect(result.stdout).not.toContain('TOP_SECRET_CANARY_999');
      expect(result.stdout).not.toContain('OPC_HOST_CANARY_SECRET');
    } finally {
      if (previousValue === undefined) {
        delete process.env.OPC_HOST_CANARY_SECRET;
      } else {
        process.env.OPC_HOST_CANARY_SECRET = previousValue;
      }
    }

    expect(await listContainersByRunId(runId)).toBe('');
  }, 15_000);

  it('3. blocks outbound TCP and DNS egress under networkMode=none', async () => {
    const runId = makeRunId('egress');
    const result = await runner.run({
      runId,
      networkMode: 'none',
      timeoutMs: 15_000,
      command: [
        'python3',
        '-c',
        [
          'import socket, sys',
          'errors = []',
          'try:',
          "  s = socket.create_connection(('1.1.1.1', 53), timeout=2)",
          '  s.close()',
          "  sys.stderr.write('UNEXPECTED_TCP_SUCCESS\\n')",
          '  sys.exit(0)',
          'except OSError as e:',
          '  errors.append(f"tcp:{e}")',
          'try:',
          "  socket.getaddrinfo('example.com', 80)",
          "  sys.stderr.write('UNEXPECTED_DNS_SUCCESS\\n')",
          '  sys.exit(0)',
          'except OSError as e:',
          '  errors.append(f"dns:{e}")',
          "print(';'.join(errors))",
          'sys.exit(42)',
        ].join('\n'),
      ],
    });

    expect(result.timedOut).toBe(false);
    expect(result.exitCode).toBe(42);
    expect(result.stderr).not.toContain('UNEXPECTED_TCP_SUCCESS');
    expect(result.stderr).not.toContain('UNEXPECTED_DNS_SUCCESS');
    expect(result.stdout).toContain('tcp:');
    expect(result.stdout).toContain('dns:');
    expect(await listContainersByRunId(runId)).toBe('');
  }, 15_000);

  it('4. enforces read-only /input mount and read-only rootfs (/etc)', async () => {
    const runId = makeRunId('readonly');
    const result = await runner.run({
      runId,
      networkMode: 'none',
      timeoutMs: 15_000,
      inputFiles: {
        'immutable.txt': 'locked',
      },
      command: [
        'python3',
        '-c',
        [
          'import errno, sys',
          "targets = ['/input/pwn.txt', '/etc/pwn.txt']",
          'results = []',
          'for path in targets:',
          '  try:',
          "    with open(path, 'w', encoding='utf-8') as f:",
          "      f.write('pwned')",
          "    sys.stderr.write(f'UNEXPECTED_WRITE:{path}\\n')",
          '    sys.exit(0)',
          '  except OSError as e:',
          '    results.append(f"{path}:{errno.errorcode.get(e.errno, e.errno)}")',
          "print(','.join(results))",
          'sys.exit(43)',
        ].join('\n'),
      ],
    });

    expect(result.timedOut).toBe(false);
    expect(result.exitCode).toBe(43);
    expect(result.stderr).not.toContain('UNEXPECTED_WRITE');
    expect(result.stdout).toContain('/input/pwn.txt:EROFS');
    expect(result.stdout).toContain('/etc/pwn.txt:EROFS');
    expect(await listContainersByRunId(runId)).toBe('');
  }, 15_000);

  it('5a. rejects path traversal, drive letters, backslashes, and restricted network before launch', async () => {
    const invalidInputPaths = ['../escape.txt', 'sub/../../escape.txt', '/etc/passwd', 'C:\\Windows\\win.ini', 'a\\b.txt'];
    for (const badPath of invalidInputPaths) {
      let caught: unknown;
      try {
        await runner.run({
          runId: makeRunId('bad-in'),
          networkMode: 'none',
          timeoutMs: 5_000,
          inputFiles: { [badPath]: 'x' },
          command: ['python3', '-c', 'print(1)'],
        });
      } catch (error: unknown) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(OpcError);
      expect((caught as OpcError).code).toBe('VALIDATION_ERROR');
    }

    const invalidOutputPaths = ['../leak.txt', '/etc/passwd', 'C:/secret.txt', 'dir\\leak.txt'];
    for (const badPath of invalidOutputPaths) {
      let caught: unknown;
      try {
        await runner.run({
          runId: makeRunId('bad-out'),
          networkMode: 'none',
          timeoutMs: 5_000,
          outputFilePaths: [badPath],
          command: ['python3', '-c', 'print(1)'],
        });
      } catch (error: unknown) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(OpcError);
      expect((caught as OpcError).code).toBe('VALIDATION_ERROR');
    }

    let restrictedCaught: unknown;
    try {
      await runner.run({
        runId: makeRunId('bad-net'),
        networkMode: 'restricted',
        timeoutMs: 5_000,
        command: ['python3', '-c', 'print(1)'],
      });
    } catch (error: unknown) {
      restrictedCaught = error;
    }
    expect(restrictedCaught).toBeInstanceOf(OpcError);
    expect((restrictedCaught as OpcError).code).toBe('VALIDATION_ERROR');
  });

  it('5b. rejects container-created file symlink and directory symlink escapes in /output', async () => {
    const fileSymlinkRunId = makeRunId('symfile');
    let fileSymlinkError: unknown;
    try {
      await runner.run({
        runId: fileSymlinkRunId,
        networkMode: 'none',
        timeoutMs: 15_000,
        outputFilePaths: ['leak.txt'],
        command: ['python3', '-c', "import os; os.symlink('/etc/passwd', '/output/leak.txt')"],
      });
    } catch (error: unknown) {
      fileSymlinkError = error;
    }
    expect(fileSymlinkError).toBeInstanceOf(OpcError);
    expect((fileSymlinkError as OpcError).code).toBe('VALIDATION_ERROR');
    expect(await listContainersByRunId(fileSymlinkRunId)).toBe('');

    const dirSymlinkRunId = makeRunId('symdir');
    let dirSymlinkError: unknown;
    try {
      await runner.run({
        runId: dirSymlinkRunId,
        networkMode: 'none',
        timeoutMs: 15_000,
        outputFilePaths: ['dirlink/passwd'],
        command: ['python3', '-c', "import os; os.symlink('/etc', '/output/dirlink')"],
      });
    } catch (error: unknown) {
      dirSymlinkError = error;
    }
    expect(dirSymlinkError).toBeInstanceOf(OpcError);
    expect((dirSymlinkError as OpcError).code).toBe('VALIDATION_ERROR');
    expect(await listContainersByRunId(dirSymlinkRunId)).toBe('');
  }, 20_000);

  it('5c. rejects cast networkMode ("host"/"bridge") pre-launch and rejects container-created file/directory symlink escapes on binaryOutputFilePaths', async () => {
    for (const badNetworkMode of ['host', 'bridge']) {
      let netCaught: unknown;
      try {
        await runner.run({
          runId: makeRunId(`bad-net-${badNetworkMode}`),
          networkMode: badNetworkMode as never,
          timeoutMs: 5_000,
          command: ['python3', '-c', 'print(1)'],
        });
      } catch (error: unknown) {
        netCaught = error;
      }
      expect(netCaught).toBeInstanceOf(OpcError);
      expect((netCaught as OpcError).code).toBe('VALIDATION_ERROR');
      expect((netCaught as OpcError).message).toBe(
        `Unsupported networkMode "${badNetworkMode}": only 'none' is supported until an egress proxy is configured`,
      );
    }

    let binaryCallbackInvoked = false;
    const binFileSymlinkRunId = makeRunId('binsymfile');
    let binFileSymlinkError: unknown;
    try {
      await runner.run({
        runId: binFileSymlinkRunId,
        networkMode: 'none',
        timeoutMs: 15_000,
        binaryOutputFilePaths: ['leak.bin'],
        onBinaryOutput: async () => {
          binaryCallbackInvoked = true;
        },
        command: ['python3', '-c', "import os; os.symlink('/etc/passwd', '/output/leak.bin')"],
      });
    } catch (error: unknown) {
      binFileSymlinkError = error;
    }
    expect(binFileSymlinkError).toBeInstanceOf(OpcError);
    expect((binFileSymlinkError as OpcError).code).toBe('VALIDATION_ERROR');
    expect((binFileSymlinkError as OpcError).message).toMatch(
      /^(?:Refusing symlink in sandbox output path|Sandbox output path escapes staging directory): leak\.bin$/,
    );
    expect(binaryCallbackInvoked).toBe(false);
    expect(await listContainersByRunId(binFileSymlinkRunId)).toBe('');

    const binDirSymlinkRunId = makeRunId('binsymdir');
    let binDirSymlinkError: unknown;
    try {
      await runner.run({
        runId: binDirSymlinkRunId,
        networkMode: 'none',
        timeoutMs: 15_000,
        binaryOutputFilePaths: ['dirlink/passwd'],
        onBinaryOutput: async () => {
          binaryCallbackInvoked = true;
        },
        command: ['python3', '-c', "import os; os.symlink('/etc', '/output/dirlink')"],
      });
    } catch (error: unknown) {
      binDirSymlinkError = error;
    }
    expect(binDirSymlinkError).toBeInstanceOf(OpcError);
    expect((binDirSymlinkError as OpcError).code).toBe('VALIDATION_ERROR');
    expect((binDirSymlinkError as OpcError).message).toMatch(
      /^(?:Refusing symlink in sandbox output path|Sandbox output path escapes staging directory): dirlink\/passwd$/,
    );
    expect(binaryCallbackInvoked).toBe(false);
    expect(await listContainersByRunId(binDirSymlinkRunId)).toBe('');
  }, 20_000);

  it('6. kills infinite loop at timeoutMs=1500 within ~3s and leaves zero orphan containers', async () => {
    const runId = makeRunId('timeout');
    const startedAt = Date.now();
    const result = await runner.run({
      runId,
      networkMode: 'none',
      timeoutMs: 1_500,
      command: ['python3', '-c', 'import time\nwhile True:\n  time.sleep(0.1)'],
    });
    const wallElapsedMs = Date.now() - startedAt;

    expect(result.timedOut).toBe(true);
    expect(result.exitCode).toBeNull();
    expect(wallElapsedMs).toBeLessThan(3_500);
    expect(await listContainersByRunId(runId)).toBe('');
  }, 10_000);

  it('7. enforces zero effective capabilities (CapEff=0, NoNewPrivs=1) and matches host UID:GID on Linux while writing /output', async () => {
    const runId = makeRunId('caps-uid');
    const result = await runner.run({
      runId,
      networkMode: 'none',
      timeoutMs: 15_000,
      inputFiles: {
        'probe.txt': 'ok',
      },
      outputFilePaths: ['status.json'],
      command: [
        'python3',
        '-c',
        [
          'import json, os',
          "status_lines = open('/proc/self/status', 'r', encoding='utf-8').read().splitlines()",
          "status = dict(line.split(':', 1) for line in status_lines if ':' in line)",
          "payload = {",
          "  'uid': os.getuid(),",
          "  'gid': os.getgid(),",
          "  'input': open('/input/probe.txt', 'r', encoding='utf-8').read(),",
          "  'capEff': status.get('CapEff', '').strip(),",
          "  'capPrm': status.get('CapPrm', '').strip(),",
          "  'noNewPrivs': status.get('NoNewPrivs', '').strip(),",
          '}',
          "open('/output/status.json', 'w', encoding='utf-8').write(json.dumps(payload))",
        ].join('\n'),
      ],
    });

    expect(result.timedOut).toBe(false);
    expect(result.exitCode).toBe(0);
    const parsed = JSON.parse(result.outputs['status.json']!) as {
      uid: number;
      gid: number;
      input: string;
      capEff: string;
      capPrm: string;
      noNewPrivs: string;
    };
    expect(parsed.input).toBe('ok');
    expect(parsed.capEff).toBe('0000000000000000');
    expect(parsed.capPrm).toBe('0000000000000000');
    expect(parsed.noNewPrivs).toBe('1');
    if (process.platform === 'linux' && typeof process.geteuid === 'function') {
      expect(parsed.uid).toBe(process.geteuid());
      if (typeof process.getegid === 'function') {
        const tmpStat = await lstat(tmpdir());
        const expectedGid = (tmpStat.mode & 0o2000) !== 0 ? tmpStat.gid : process.getegid();
        expect(parsed.gid).toBe(expectedGid);
      }
    }
    expect(await listContainersByRunId(runId)).toBe('');
  }, 15_000);

  it('8. terminates and cleans up quota-tracked runs when container chmods /output subdir unreadable on non-root Linux', async () => {
    const runId = makeRunId('chmod-lock');
    const startedAt = Date.now();
    const isNonRootLinux =
      process.platform === 'linux' &&
      typeof process.geteuid === 'function' &&
      process.geteuid() !== 0;

    let caught: unknown;
    let onBinaryOutputCalled = false;
    try {
      await runner.run({
        runId,
        networkMode: 'none',
        timeoutMs: isNonRootLinux ? 10_000 : 2_000,
        binaryOutputFilePaths: ['result.bin'],
        maxTotalOutputBytes: 1024 * 1024,
        onBinaryOutput: async () => {
          onBinaryOutputCalled = true;
        },
        command: [
          'python3',
          '-c',
          isNonRootLinux
            ? [
                'import os, time',
                "os.makedirs('/output/locked/nested', exist_ok=True)",
                "open('/output/locked/nested/payload.bin', 'wb').write(b'x' * 4096)",
                "os.symlink('/etc/passwd', '/output/sym_outside')",
                "os.symlink('/etc', '/output/sym_dir_outside')",
                "os.chmod('/output/locked/nested', 0o000)",
                "os.chmod('/output/locked', 0o000)",
                'time.sleep(8)',
              ].join('\n')
            : [
                'import os',
                "os.makedirs('/output/locked/nested', exist_ok=True)",
                "open('/output/locked/nested/payload.bin', 'wb').write(b'x' * 4096)",
                "open('/output/result.bin', 'wb').write(b'ok')",
              ].join('\n'),
        ],
      });
    } catch (error: unknown) {
      caught = error;
    }

    const wallElapsedMs = Date.now() - startedAt;
    if (isNonRootLinux) {
      expect(caught).toBeInstanceOf(OpcError);
      expect((caught as OpcError).code).toBe('VALIDATION_ERROR');
      expect((caught as OpcError).message).toContain('unreadable');
      expect(onBinaryOutputCalled).toBe(false);
      expect(wallElapsedMs).toBeLessThan(6_000);
    } else {
      expect(caught).toBeUndefined();
      expect(onBinaryOutputCalled).toBe(true);
    }

    expect(await listContainersByRunId(runId)).toBe('');
    const leftoverStaging = (await readdir(tmpdir())).filter((entry) =>
      entry.startsWith(`opc-sbx-${runId}-`),
    );
    expect(leftoverStaging).toEqual([]);
  }, 15_000);
});
