import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { LocalArtifactStore, WebhookNotificationAdapter } from '@opc/gateway';
import { CommandBus, createPgPool } from '@opc/kernel';
import { createOpcServer } from './app.js';

export * from './app.js';
export * from './auth.js';

const DEFAULT_DATABASE_URL = 'postgresql://opc:opc_dev_only@127.0.0.1:54329/opc_dev';
const DEFAULT_HOST = '127.0.0.1';
const DEFAULT_PORT = 3001;

function parsePort(raw: string | undefined): number {
  if (raw === undefined || raw.trim().length === 0) {
    return DEFAULT_PORT;
  }
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < 0 || parsed > 65535) {
    throw new Error(`Invalid PORT environment variable: ${raw}`);
  }
  return parsed;
}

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

export async function startServerFromEnv(): Promise<void> {
  const databaseUrl = process.env['OPC_DATABASE_URL']?.trim() || DEFAULT_DATABASE_URL;
  const host = process.env['HOST']?.trim() || DEFAULT_HOST;
  const port = parsePort(process.env['PORT']);

  const currentDir = dirname(fileURLToPath(import.meta.url));
  const consoleDistDir =
    process.env['OPC_CONSOLE_DIST_DIR']?.trim() || resolve(currentDir, '../../console/dist');

  const webhookUrl = process.env['OPC_WEBHOOK_URL']?.trim();
  const webhookSecret = process.env['OPC_WEBHOOK_SECRET']?.trim();
  const notifier =
    webhookUrl !== undefined && webhookUrl.length > 0
      ? new WebhookNotificationAdapter({
          url: webhookUrl,
          ...(webhookSecret !== undefined && webhookSecret.length > 0
            ? { secret: webhookSecret }
            : {}),
        })
      : undefined;

  const artifactDir =
    process.env['OPC_ARTIFACT_DIR']?.trim() || resolve(process.cwd(), '.opc-artifacts');
  const artifactStore = new LocalArtifactStore(resolve(artifactDir));

  const pool = createPgPool(databaseUrl);
  const bus = new CommandBus(pool);
  const app = createOpcServer({
    pool,
    bus,
    ...(notifier !== undefined ? { notifier } : {}),
    consoleDistDir,
    artifactStore,
  });

  const shutdown = async (): Promise<void> => {
    await app.close().catch(() => undefined);
    await pool.end().catch(() => undefined);
    process.exit(0);
  };

  process.once('SIGINT', () => void shutdown());
  process.once('SIGTERM', () => void shutdown());

  const address = await app.listen({ host, port });
  process.stdout.write(`OPC OS Server listening at ${address}\n`);
}

if (isExecutedDirectly()) {
  void startServerFromEnv().catch((error: unknown) => {
    const message = error instanceof Error ? error.stack ?? error.message : String(error);
    process.stderr.write(`Failed to start OPC OS Server: ${message}\n`);
    process.exit(1);
  });
}
