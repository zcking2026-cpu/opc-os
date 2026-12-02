import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CommandBus, createPgPool } from '@opc/kernel';
import { FileExternalEpochAnchor } from '@opc/operations';
import { runCli } from './cli.js';

export * from './cli.js';

const DEFAULT_DATABASE_URL = 'postgresql://opc:opc_dev_only@127.0.0.1:54329/opc_dev';

function isExecutedDirectly(): boolean {
  const argv1 = process.argv[1];
  if (argv1 === undefined || argv1.length === 0) {
    return false;
  }
  const currentFile = fileURLToPath(import.meta.url);
  const entryFile = resolve(argv1);
  if (process.platform === 'win32') {
    return currentFile.toLowerCase() === entryFile.toLowerCase();
  }
  return currentFile === entryFile;
}

async function main(): Promise<void> {
  const databaseUrl = process.env['OPC_DATABASE_URL']?.trim() || DEFAULT_DATABASE_URL;
  const defaultToken = process.env['OPC_TOKEN']?.trim();
  const artifactDir = process.env['OPC_ARTIFACT_DIR']?.trim() || resolve(process.cwd(), '.opc-artifacts');
  const drAnchorDir = process.env['OPC_DR_ANCHOR_DIR']?.trim() || resolve(artifactDir, 'dr-anchors');
  const recoveryAuthority = new FileExternalEpochAnchor(resolve(drAnchorDir));
  const pool = createPgPool(databaseUrl);
  const bus = new CommandBus(pool, { recoveryAuthority });

  try {
    const result = await runCli(process.argv.slice(2), {
      pool,
      bus,
      recoveryAuthority,
      ...(defaultToken !== undefined && defaultToken.length > 0 ? { defaultToken } : {}),
    });
    if (result.stdout.length > 0) {
      process.stdout.write(result.stdout);
    }
    if (result.stderr.length > 0) {
      process.stderr.write(result.stderr);
    }
    process.exitCode = result.exitCode;
  } finally {
    await pool.end().catch(() => undefined);
  }
}

if (isExecutedDirectly()) {
  void main().catch((error: unknown) => {
    const message = error instanceof Error ? error.stack ?? error.message : String(error);
    process.stderr.write(`${message}\n`);
    process.exitCode = 1;
  });
}
