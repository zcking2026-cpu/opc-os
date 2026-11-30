import { createHash } from 'node:crypto';
import { readdir, readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { OpcError } from '@opc/shared';
import type { Pool, PoolClient } from 'pg';

const MIGRATION_ADVISORY_LOCK_KEY = '749201843';

export interface MigrationRunResult {
  applied: string[];
  skipped: string[];
}

interface MigrationFile {
  filename: string;
  sha256: string;
  sql: string;
}

interface AppliedMigrationRow {
  filename: string;
  sha256: string;
}

async function readMigrationFiles(migrationsDir: string): Promise<MigrationFile[]> {
  if (migrationsDir.trim().length === 0) {
    throw new OpcError('VALIDATION_ERROR', 'migrationsDir must not be empty');
  }

  let dirStats;
  try {
    dirStats = await stat(migrationsDir);
  } catch (error) {
    throw new OpcError('VALIDATION_ERROR', `Invalid migrations directory: ${migrationsDir}`, {
      migrationsDir,
      cause: error instanceof Error ? error.message : String(error),
    });
  }

  if (!dirStats.isDirectory()) {
    throw new OpcError('VALIDATION_ERROR', `migrationsDir is not a directory: ${migrationsDir}`, {
      migrationsDir,
    });
  }

  const entries = await readdir(migrationsDir, { withFileTypes: true });
  const filenames = entries
    .filter((entry) => entry.isFile() && entry.name.endsWith('.sql'))
    .map((entry) => entry.name)
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

  const files: MigrationFile[] = [];
  for (const filename of filenames) {
    const content = await readFile(join(migrationsDir, filename));
    const sha256 = createHash('sha256').update(content).digest('hex');
    files.push({
      filename,
      sha256,
      sql: content.toString('utf8'),
    });
  }
  return files;
}

async function applyMigrationInTransaction(
  client: PoolClient,
  migration: MigrationFile,
  onRollbackFailure: () => void,
): Promise<void> {
  await client.query('BEGIN');
  try {
    await client.query(migration.sql);
    await client.query(
      'INSERT INTO public.opc_schema_migrations (filename, sha256) VALUES ($1, $2)',
      [migration.filename, migration.sha256],
    );
    await client.query('COMMIT');
  } catch (error) {
    try {
      await client.query('ROLLBACK');
    } catch {
      onRollbackFailure();
      // Preserve the SQL failure over secondary rollback errors.
    }
    throw error;
  }
}

/**
 * Run pending `.sql` migrations in lexical order under a PostgreSQL advisory lock,
 * verifying SHA-256 checksums of already-applied migrations before applying new ones.
 */
export async function runMigrations(
  pool: Pool,
  migrationsDir: string,
): Promise<MigrationRunResult> {
  const files = await readMigrationFiles(migrationsDir);
  const client = await pool.connect();
  let destroyClient = false;

  try {
    await client.query('SELECT pg_advisory_lock($1::bigint)', [MIGRATION_ADVISORY_LOCK_KEY]);

    await client.query(`
      CREATE TABLE IF NOT EXISTS public.opc_schema_migrations (
        filename text PRIMARY KEY,
        sha256 text NOT NULL,
        applied_at timestamptz NOT NULL DEFAULT now()
      );
    `);

    const existingResult = await client.query<AppliedMigrationRow>(
      'SELECT filename, sha256 FROM public.opc_schema_migrations ORDER BY filename ASC',
    );
    const appliedChecksums = new Map<string, string>();
    for (const row of existingResult.rows) {
      appliedChecksums.set(row.filename, row.sha256);
    }

    const skipped: string[] = [];
    const pending: MigrationFile[] = [];

    for (const file of files) {
      const recordedSha256 = appliedChecksums.get(file.filename);
      if (recordedSha256 !== undefined) {
        if (recordedSha256 !== file.sha256) {
          throw new OpcError(
            'VALIDATION_ERROR',
            `Migration checksum mismatch for ${file.filename}`,
            {
              filename: file.filename,
              expectedSha256: recordedSha256,
              actualSha256: file.sha256,
            },
          );
        }
        skipped.push(file.filename);
      } else {
        pending.push(file);
      }
    }

    const applied: string[] = [];
    for (const migration of pending) {
      await applyMigrationInTransaction(client, migration, () => {
        destroyClient = true;
      });
      applied.push(migration.filename);
    }

    return { applied, skipped };
  } finally {
    try {
      await client.query('SELECT pg_advisory_unlock($1::bigint)', [MIGRATION_ADVISORY_LOCK_KEY]);
    } catch {
      destroyClient = true;
      // Destroy the client on release so pg discards any lingering session-level advisory lock or aborted state.
    }
    client.release(destroyClient);
  }
}
