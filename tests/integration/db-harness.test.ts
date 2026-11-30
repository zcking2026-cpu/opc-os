import { randomUUID } from 'node:crypto';
import { copyFile, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { runMigrations, withIsolatedTestDb, withTransaction } from '../../packages/kernel/src/index.js';
import { OpcError } from '../../packages/shared/src/index.js';

const REPO_MIGRATIONS_DIR = resolve(process.cwd(), 'migrations');

describe('PG16 + pgvector migration and isolated test DB harness', () => {
  it('applies migrations once and skips idempotently on re-run', async () => {
    const emptyDir = await mkdtemp(join(tmpdir(), 'opc-empty-migrations-'));
    try {
      const dirEntries = await readdir(REPO_MIGRATIONS_DIR, { withFileTypes: true });
      const expectedMigrations = dirEntries
        .filter((entry) => entry.isFile() && entry.name.endsWith('.sql'))
        .map((entry) => entry.name)
        .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

      expect(expectedMigrations).toContain('0000_phase0_meta.sql');
      expect(expectedMigrations).toContain('0001_m1_kernel.sql');

      await withIsolatedTestDb(emptyDir, async (pool) => {
        const firstPass = await runMigrations(pool, REPO_MIGRATIONS_DIR);
        expect(firstPass.applied).toEqual(expectedMigrations);
        expect(firstPass.skipped).toEqual([]);

        const secondPass = await runMigrations(pool, REPO_MIGRATIONS_DIR);
        expect(secondPass.applied).toEqual([]);
        expect(secondPass.skipped).toEqual(expectedMigrations);
      });
    } finally {
      await rm(emptyDir, { recursive: true, force: true });
    }
  });

  it('throws OpcError(VALIDATION_ERROR) when an applied migration checksum drifts', async () => {
    const tempDir = await mkdtemp(join(tmpdir(), 'opc-drift-migrations-'));
    try {
      const targetSql = join(tempDir, '0000_phase0_meta.sql');
      await copyFile(join(REPO_MIGRATIONS_DIR, '0000_phase0_meta.sql'), targetSql);

      await withIsolatedTestDb(tempDir, async (pool) => {
        await writeFile(targetSql, '-- drifted checksum\nSELECT 1;\n', 'utf8');

        let caught: unknown;
        try {
          await runMigrations(pool, tempDir);
        } catch (error) {
          caught = error;
        }

        expect(caught).toBeInstanceOf(OpcError);
        expect((caught as OpcError).code).toBe('VALIDATION_ERROR');
      });
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it('supports pgvector <-> similarity queries on opc.phase0_fact_canary', async () => {
    await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
      const companyId = randomUUID();
      const nearId = randomUUID();
      const farId = randomUUID();

      await pool.query(
        `INSERT INTO opc.phase0_fact_canary (company_id, id, note, embedding)
         VALUES ($1, $2, $3, $4::vector), ($1, $5, $6, $7::vector)`,
        [companyId, nearId, 'near fact', '[1,0,0]', farId, 'far fact', '[0,1,0]'],
      );

      const result = await pool.query<{ id: string; note: string; distance: number }>(
        `SELECT id, note, (embedding <-> $1::vector) AS distance
         FROM opc.phase0_fact_canary
         WHERE company_id = $2
         ORDER BY embedding <-> $1::vector ASC
         LIMIT 1`,
        ['[0.9,0.1,0]', companyId],
      );

      expect(result.rows).toHaveLength(1);
      expect(result.rows[0]?.id).toBe(nearId);
      expect(result.rows[0]?.note).toBe('near fact');
      expect(result.rows[0]?.distance).toBeLessThan(0.2);
    });
  });

  it('allows INSERT and rejects UPDATE and DELETE on opc.phase0_fact_canary', async () => {
    await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
      const companyId = randomUUID();
      const factId = randomUUID();

      await pool.query(
        `INSERT INTO opc.phase0_fact_canary (company_id, id, note, embedding)
         VALUES ($1, $2, $3, $4::vector)`,
        [companyId, factId, 'immutable canary', '[0.5,0.5,0]'],
      );

      await expect(
        pool.query('UPDATE opc.phase0_fact_canary SET note = $1 WHERE id = $2', [
          'mutated',
          factId,
        ]),
      ).rejects.toThrow(/immutable fact cannot be modified or deleted/);

      await expect(
        pool.query('DELETE FROM opc.phase0_fact_canary WHERE id = $1', [factId]),
      ).rejects.toThrow(/immutable fact cannot be modified or deleted/);
    });
  });

  it('commits on success and rolls back on error in withTransaction', async () => {
    await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
      const companyId = randomUUID();
      const committedId = randomUUID();
      const rolledBackId = randomUUID();

      await withTransaction(pool, async (client) => {
        await client.query(
          `INSERT INTO opc.phase0_fact_canary (company_id, id, note, embedding)
           VALUES ($1, $2, $3, $4::vector)`,
          [companyId, committedId, 'committed', '[1,0,0]'],
        );
      });

      await expect(
        withTransaction(pool, async (client) => {
          await client.query(
            `INSERT INTO opc.phase0_fact_canary (company_id, id, note, embedding)
             VALUES ($1, $2, $3, $4::vector)`,
            [companyId, rolledBackId, 'rolled back', '[0,1,0]'],
          );
          throw new Error('force rollback');
        }),
      ).rejects.toThrow('force rollback');

      const rows = await pool.query<{ id: string }>(
        'SELECT id FROM opc.phase0_fact_canary WHERE company_id = $1 ORDER BY created_at ASC',
        [companyId],
      );
      expect(rows.rows.map((row) => row.id)).toEqual([committedId]);
    });
  });
});
