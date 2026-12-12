import { spawnSync } from 'node:child_process';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const THIS_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(THIS_DIR, '..');
const IS_WINDOWS = process.platform === 'win32';

function runStep(command, args, env = process.env) {
  const result = IS_WINDOWS
    ? spawnSync([command, ...args].join(' '), {
        cwd: REPO_ROOT,
        stdio: 'inherit',
        shell: true,
        env,
      })
    : spawnSync(command, args, {
        cwd: REPO_ROOT,
        stdio: 'inherit',
        shell: false,
        env,
      });

  if (result.error) {
    console.error(`Failed to execute "${command} ${args.join(' ')}":`, result.error);
    process.exit(1);
  }
  if (result.status !== 0) {
    process.exit(result.status ?? 1);
  }
}

runStep('pnpm', ['build:console']);
runStep(
  'pnpm',
  [
    'exec',
    'vitest',
    'run',
    'tests/unit/console-v02-forms.test.ts',
    'tests/unit/console-v03-forms.test.ts',
    'tests/unit/console-v10-forms.test.ts',
    'tests/unit/console-ui-refactor.test.ts',
    '--maxWorkers=4',
  ],
  {
    ...process.env,
    OPC_REQUIRE_CONSOLE_BUNDLE: '1',
  },
);
