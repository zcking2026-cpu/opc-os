import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Pool, PoolClient } from 'pg';
import { describe, expect, it } from 'vitest';
import { withTransaction } from '../src/db/client.js';
import { runMigrations } from '../src/db/migrate.js';

interface QueryResultStub {
  readonly rows: readonly Record<string, unknown>[];
}

function createMockPool(
  onQuery: (sql: string, params?: readonly unknown[]) => Promise<QueryResultStub> | QueryResultStub,
): {
  readonly pool: Pool;
  readonly releaseCalls: (Error | boolean | undefined)[];
} {
  const releaseCalls: (Error | boolean | undefined)[] = [];
  const client = {
    async query(sql: string, params?: readonly unknown[]): Promise<QueryResultStub> {
      return await onQuery(sql, params);
    },
    release(err?: Error | boolean): void {
      releaseCalls.push(err);
    },
  };

  const pool = {
    async connect(): Promise<PoolClient> {
      return client as unknown as PoolClient;
    },
  };

  return {
    pool: pool as unknown as Pool,
    releaseCalls,
  };
}

describe('withTransaction pool client cleanup', () => {
  it('calls client.release(false) on normal commit', async () => {
    const { pool, releaseCalls } = createMockPool(() => ({ rows: [] }));

    const result = await withTransaction(pool, async (client) => {
      await client.query('SELECT 1');
      return 'ok';
    });

    expect(result).toBe('ok');
    expect(releaseCalls).toEqual([false]);
  });

  it('calls client.release(false) when callback throws and ROLLBACK succeeds', async () => {
    const { pool, releaseCalls } = createMockPool(() => ({ rows: [] }));

    await expect(
      withTransaction(pool, async () => {
        throw new Error('business failure');
      }),
    ).rejects.toThrow('business failure');

    expect(releaseCalls).toEqual([false]);
  });

  it('calls client.release(true) and preserves original error when ROLLBACK fails', async () => {
    const { pool, releaseCalls } = createMockPool((sql) => {
      if (sql === 'ROLLBACK') {
        throw new Error('connection reset during rollback');
      }
      return { rows: [] };
    });

    await expect(
      withTransaction(pool, async () => {
        throw new Error('original query failure');
      }),
    ).rejects.toThrow('original query failure');

    expect(releaseCalls).toEqual([true]);
  });
});

describe('runMigrations pool client cleanup and advisory lock disposal', () => {
  async function withSingleMigrationDir(fn: (dir: string) => Promise<void>): Promise<void> {
    const dir = await mkdtemp(join(tmpdir(), 'opc-migrate-cleanup-'));
    try {
      await writeFile(join(dir, '0001_init.sql'), 'SELECT 1;\n', 'utf8');
      await fn(dir);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }

  it('calls client.release(false) when migrations and unlock succeed', async () => {
    const { pool, releaseCalls } = createMockPool(() => ({ rows: [] }));

    await withSingleMigrationDir(async (dir) => {
      const result = await runMigrations(pool, dir);
      expect(result.applied).toEqual(['0001_init.sql']);
      expect(result.skipped).toEqual([]);
    });

    expect(releaseCalls).toEqual([false]);
  });

  it('calls client.release(true) when pg_advisory_unlock fails after migrations', async () => {
    const { pool, releaseCalls } = createMockPool((sql) => {
      if (sql.includes('pg_advisory_unlock')) {
        throw new Error('unlock failed on broken socket');
      }
      return { rows: [] };
    });

    await withSingleMigrationDir(async (dir) => {
      const result = await runMigrations(pool, dir);
      expect(result.applied).toEqual(['0001_init.sql']);
    });

    expect(releaseCalls).toEqual([true]);
  });

  it('calls client.release(false) when migration fails and both ROLLBACK and unlock succeed', async () => {
    const { pool, releaseCalls } = createMockPool((sql) => {
      if (sql === 'SELECT 1;\n') {
        throw new Error('syntax error in migration');
      }
      return { rows: [] };
    });

    await withSingleMigrationDir(async (dir) => {
      await expect(runMigrations(pool, dir)).rejects.toThrow('syntax error in migration');
    });

    expect(releaseCalls).toEqual([false]);
  });

  it('calls client.release(true) and preserves SQL error when ROLLBACK fails even if unlock succeeds', async () => {
    const { pool, releaseCalls } = createMockPool((sql) => {
      if (sql === 'SELECT 1;\n') {
        throw new Error('migration sql failed');
      }
      if (sql === 'ROLLBACK') {
        throw new Error('rollback failed');
      }
      return { rows: [] };
    });

    await withSingleMigrationDir(async (dir) => {
      await expect(runMigrations(pool, dir)).rejects.toThrow('migration sql failed');
    });

    expect(releaseCalls).toEqual([true]);
  });

  it('calls client.release(true) when migration fails and pg_advisory_unlock fails', async () => {
    const { pool, releaseCalls } = createMockPool((sql) => {
      if (sql === 'SELECT 1;\n') {
        throw new Error('migration sql failed');
      }
      if (sql.includes('pg_advisory_unlock')) {
        throw new Error('unlock failed in aborted state');
      }
      return { rows: [] };
    });

    await withSingleMigrationDir(async (dir) => {
      await expect(runMigrations(pool, dir)).rejects.toThrow('migration sql failed');
    });

    expect(releaseCalls).toEqual([true]);
  });
});
