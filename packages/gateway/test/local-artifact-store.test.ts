import { createHash } from 'node:crypto';
import { mkdtemp, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { OpcError } from '@opc/shared';
import { LocalArtifactStore } from '../src/index.js';

async function* chunksFromBuffers(buffers: readonly Uint8Array[]): AsyncGenerator<Uint8Array> {
  for (const buf of buffers) {
    yield buf;
  }
}

describe('LocalArtifactStore streaming & verified path', () => {
  const tempDirs: string[] = [];

  async function makeTempDir(prefix: string): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(async () => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!;
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('streams chunks into content-addressed storage, verifies SHA-256, and resolves verified path', async () => {
    const root = await makeTempDir('opc-las-stream-');
    const store = new LocalArtifactStore(root);

    const part1 = Buffer.from('hello-stream-');
    const part2 = Buffer.from('binary-\x00\x01\x02\xff-payload');
    const combined = Buffer.concat([part1, part2]);
    const expectedHash = createHash('sha256').update(combined).digest('hex');

    const receipt = await store.writeStream({
      companyId: 'comp_123',
      logicalId: 'media/sample.bin',
      stream: chunksFromBuffers([part1, part2]),
      maxBytes: combined.byteLength,
    });

    expect(receipt.contentHash).toBe(expectedHash);
    expect(receipt.byteLength).toBe(combined.byteLength);
    expect(receipt.storageRef).toBe(`blobs/${expectedHash.slice(0, 2)}/${expectedHash}`);

    const verified = await store.resolveVerifiedPath(receipt.storageRef, receipt.contentHash);
    expect(verified.byteLength).toBe(combined.byteLength);
    expect(verified.path).toContain(expectedHash);

    const readBack = await store.readVerified(receipt.storageRef, receipt.contentHash);
    expect(Buffer.from(readBack).equals(combined)).toBe(true);

    // Duplicate stream write succeeds idempotently with identical receipt
    const duplicate = await store.writeStream({
      companyId: 'comp_123',
      logicalId: 'media/sample-dup.bin',
      stream: chunksFromBuffers([combined]),
      maxBytes: combined.byteLength + 10,
    });
    expect(duplicate).toEqual(receipt);

    // No leftover temp files in .staging
    const stagingFiles = await readdir(join(root, '.staging'));
    expect(stagingFiles).toEqual([]);
  });

  it('aborts and unlinks staging temp file on maxBytes overflow and on AbortSignal', async () => {
    const root = await makeTempDir('opc-las-overflow-');
    const store = new LocalArtifactStore(root);

    let overflowErr: unknown;
    try {
      await store.writeStream({
        companyId: 'comp_123',
        logicalId: 'media/too-big.bin',
        stream: chunksFromBuffers([Buffer.alloc(60, 0x41), Buffer.alloc(60, 0x42)]),
        maxBytes: 100,
      });
    } catch (err: unknown) {
      overflowErr = err;
    }

    expect(overflowErr).toBeInstanceOf(OpcError);
    expect((overflowErr as OpcError).code).toBe('VALIDATION_ERROR');
    expect(await readdir(join(root, '.staging'))).toEqual([]);

    const controller = new AbortController();
    let abortErr: unknown;
    async function* abortingStream(): AsyncGenerator<Uint8Array> {
      yield Buffer.from('first-chunk');
      controller.abort('client disconnected');
      yield Buffer.from('second-chunk');
    }

    try {
      await store.writeStream({
        companyId: 'comp_123',
        logicalId: 'media/aborted.bin',
        stream: abortingStream(),
        maxBytes: 1024,
        signal: controller.signal,
      });
    } catch (err: unknown) {
      abortErr = err;
    }

    expect(abortErr).toBeInstanceOf(OpcError);
    expect((abortErr as OpcError).code).toBe('VALIDATION_ERROR');
    expect(await readdir(join(root, '.staging'))).toEqual([]);
  });

  it('detects tampering and enforces containment and non-symlink checks in resolveVerifiedPath', async () => {
    const root = await makeTempDir('opc-las-tamper-');
    const outsideDir = await makeTempDir('opc-las-outside-');
    const store = new LocalArtifactStore(root);

    const receipt = await store.writeContent({
      companyId: 'comp_123',
      logicalId: 'media/check.txt',
      bytes: 'original-trusted-content',
    });

    // Tamper blob bytes on disk
    const blobDiskPath = join(root, 'blobs', receipt.contentHash.slice(0, 2), receipt.contentHash);
    await writeFile(blobDiskPath, 'tampered-content', 'utf8');

    await expect(
      store.resolveVerifiedPath(receipt.storageRef, receipt.contentHash),
    ).rejects.toMatchObject({
      name: 'OpcError',
      code: 'VALIDATION_ERROR',
      message: 'Artifact content hash mismatch (tampering detected)',
    });

    // Traversal & absolute storageRef rejected
    await expect(
      store.resolveVerifiedPath('../escape.bin', receipt.contentHash),
    ).rejects.toMatchObject({ name: 'OpcError', code: 'VALIDATION_ERROR' });

    await expect(
      store.resolveVerifiedPath('/etc/passwd', receipt.contentHash),
    ).rejects.toMatchObject({ name: 'OpcError', code: 'VALIDATION_ERROR' });

    // Symlink inside store pointing outside rejected (skip gracefully if OS denies symlink creation)
    const outsideFile = join(outsideDir, 'secret.txt');
    const secretBytes = Buffer.from('secret-outside-bytes');
    const secretHash = createHash('sha256').update(secretBytes).digest('hex');
    await writeFile(outsideFile, secretBytes);
    const symlinkPath = join(root, 'linked.txt');
    let symlinkCreated = false;
    try {
      await symlink(outsideFile, symlinkPath, 'file');
      symlinkCreated = true;
    } catch {
      symlinkCreated = false;
    }
    if (symlinkCreated) {
      await expect(store.resolveVerifiedPath('linked.txt', secretHash)).rejects.toMatchObject({
        name: 'OpcError',
        code: 'VALIDATION_ERROR',
      });
    }
  });
});
