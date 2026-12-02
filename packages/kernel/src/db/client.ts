import { OpcError } from '@opc/shared';
import { Pool, type PoolClient } from 'pg';

/**
 * Create a PostgreSQL connection pool from a validated connection string.
 */
export function createPgPool(connectionString: string): Pool {
  if (connectionString.trim().length === 0) {
    throw new OpcError('VALIDATION_ERROR', 'PostgreSQL connectionString must not be empty');
  }
  const pool = new Pool({ connectionString });
  // Prevent out-of-band idle client disconnects (e.g., PG 57P01 during teardown) from becoming unhandled EventEmitter errors.
  pool.on('error', () => undefined);
  return pool;
}

export interface TransactionOptions {
  readonly isolationLevel?: 'READ COMMITTED' | 'REPEATABLE READ' | undefined;
}

/**
 * Execute `fn` inside a single PostgreSQL transaction, committing on success and
 * rolling back on any thrown error before releasing the client.
 */
export async function withTransaction<T>(
  pool: Pool,
  fn: (client: PoolClient) => Promise<T>,
  options?: TransactionOptions,
): Promise<T> {
  const client = await pool.connect();
  let destroyClient = false;
  try {
    const beginSql =
      options?.isolationLevel === 'REPEATABLE READ'
        ? 'BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ'
        : 'BEGIN';
    await client.query(beginSql);
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    try {
      await client.query('ROLLBACK');
    } catch {
      destroyClient = true;
      // Preserve the original failure when rollback fails on a broken connection.
    }
    throw error;
  } finally {
    client.release(destroyClient);
  }
}
