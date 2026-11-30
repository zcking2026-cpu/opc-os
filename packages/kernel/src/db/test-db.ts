import { randomBytes } from 'node:crypto';
import { OpcError } from '@opc/shared';
import type { Pool } from 'pg';
import { createPgPool } from './client.js';
import { runMigrations } from './migrate.js';

const DEFAULT_ADMIN_DATABASE_URL = 'postgresql://opc:opc_dev_only@127.0.0.1:54329/postgres';
const SAFE_DB_IDENTIFIER_REGEX = /^[a-z0-9_]+$/;
const MAX_PG_IDENTIFIER_LENGTH = 63;

function assertValidDbIdentifier(dbName: string): string {
  if (
    !SAFE_DB_IDENTIFIER_REGEX.test(dbName) ||
    dbName.length > MAX_PG_IDENTIFIER_LENGTH
  ) {
    throw new OpcError('VALIDATION_ERROR', `Invalid PostgreSQL database identifier: ${dbName}`, {
      dbName,
    });
  }
  return dbName;
}

function resolveAdminDatabaseUrl(): string {
  const explicitAdminUrl = process.env['OPC_ADMIN_DATABASE_URL'];
  if (explicitAdminUrl !== undefined && explicitAdminUrl.trim().length > 0) {
    return explicitAdminUrl;
  }

  const appUrl = process.env['OPC_DATABASE_URL'];
  if (appUrl !== undefined && appUrl.trim().length > 0) {
    const parsed = new URL(appUrl);
    parsed.pathname = '/postgres';
    return parsed.toString();
  }

  return DEFAULT_ADMIN_DATABASE_URL;
}

function buildDatabaseUrl(adminUrl: string, dbName: string): string {
  const validName = assertValidDbIdentifier(dbName);
  const parsed = new URL(adminUrl);
  parsed.pathname = `/${validName}`;
  return parsed.toString();
}

/**
 * Create a fresh `opc_test_<random>` database, run all migrations from
 * `migrationsDir`, invoke `fn`, and always close the pool and drop the database
 * in `finally`.
 */
export async function withIsolatedTestDb<T>(
  migrationsDir: string,
  fn: (pool: Pool) => Promise<T>,
): Promise<T> {
  const adminUrl = resolveAdminDatabaseUrl();
  const dbName = assertValidDbIdentifier(`opc_test_${randomBytes(8).toString('hex')}`);
  const adminPool = createPgPool(adminUrl);

  let testPool: Pool | undefined;
  let dbCreated = false;

  try {
    await adminPool.query(`CREATE DATABASE "${dbName}"`);
    dbCreated = true;

    testPool = createPgPool(buildDatabaseUrl(adminUrl, dbName));
    await runMigrations(testPool, migrationsDir);
    return await fn(testPool);
  } finally {
    if (testPool !== undefined) {
      await testPool.end().catch(() => undefined);
    }
    if (dbCreated) {
      await adminPool.query(`DROP DATABASE IF EXISTS "${dbName}" WITH (FORCE)`).catch(() => undefined);
    }
    await adminPool.end().catch(() => undefined);
  }
}
