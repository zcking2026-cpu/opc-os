import { createHash, randomUUID } from 'node:crypto';
import type { Stats } from 'node:fs';
import { lstat, mkdir, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { isAbsolute, join, posix, relative, resolve, sep, win32 } from 'node:path';
import { OpcError } from '@opc/shared';

const SHA256_HEX_PATTERN = /^[0-9a-f]{64}$/;
const SAFE_COMPANY_ID_PATTERN = /^[a-zA-Z0-9_-]{1,128}$/;
const SAFE_PATH_SEGMENT_PATTERN = /^[a-zA-Z0-9._-]+$/;
const FORBIDDEN_PATH_SEGMENTS = new Set(['.', '..', '__proto__', 'constructor', 'prototype']);
const WINDOWS_RESERVED_DEVICE_NAMES = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;

/**
 * Input for writing content into `LocalArtifactStore`.
 */
export interface WriteArtifactContentInput {
  readonly companyId: string;
  readonly logicalId: string;
  readonly bytes: Uint8Array | string;
}

/**
 * Content-addressed receipt returned by `LocalArtifactStore.writeContent`.
 */
export interface StoredArtifactReceipt {
  readonly storageRef: string;
  readonly contentHash: string;
  readonly byteLength: number;
}

function isErrnoException(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && 'code' in error;
}

function isStrictlyInsideDir(rootDir: string, candidatePath: string): boolean {
  const resolvedRoot = resolve(rootDir);
  const resolvedCandidate = resolve(candidatePath);
  const rel =
    process.platform === 'win32'
      ? relative(resolvedRoot.toLowerCase(), resolvedCandidate.toLowerCase())
      : relative(resolvedRoot, resolvedCandidate);
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

function validateRelativeSegments(rawPath: string, fieldName: string): readonly string[] {
  if (typeof rawPath !== 'string' || rawPath.trim().length === 0) {
    throw new OpcError('VALIDATION_ERROR', `${fieldName} must be a non-empty relative path`, {
      fieldName,
    });
  }
  if (rawPath.includes('\0')) {
    throw new OpcError('VALIDATION_ERROR', `${fieldName} must not contain null bytes`, {
      fieldName,
    });
  }
  if (rawPath.includes('\\')) {
    throw new OpcError('VALIDATION_ERROR', `${fieldName} must not contain backslashes`, {
      fieldName,
      rawPath,
    });
  }
  if (rawPath.includes(':')) {
    throw new OpcError('VALIDATION_ERROR', `${fieldName} must not contain colons`, {
      fieldName,
      rawPath,
    });
  }
  if (isAbsolute(rawPath) || posix.isAbsolute(rawPath) || win32.isAbsolute(rawPath)) {
    throw new OpcError('VALIDATION_ERROR', `${fieldName} must not be an absolute path`, {
      fieldName,
      rawPath,
    });
  }

  const segments = rawPath.split('/');
  for (const segment of segments) {
    if (segment.length === 0 || FORBIDDEN_PATH_SEGMENTS.has(segment)) {
      throw new OpcError('VALIDATION_ERROR', `Unsafe path segment in ${fieldName}`, {
        fieldName,
        segment,
      });
    }
    if (/[. ]$/.test(segment)) {
      throw new OpcError(
        'VALIDATION_ERROR',
        `Trailing dot or space is not allowed in ${fieldName}`,
        { fieldName, segment },
      );
    }
    const dotIndex = segment.indexOf('.');
    const baseName = dotIndex === -1 ? segment : segment.slice(0, dotIndex);
    if (WINDOWS_RESERVED_DEVICE_NAMES.test(baseName)) {
      throw new OpcError(
        'VALIDATION_ERROR',
        `Reserved DOS device name is not allowed in ${fieldName}`,
        { fieldName, segment },
      );
    }
    if (!SAFE_PATH_SEGMENT_PATTERN.test(segment)) {
      throw new OpcError('VALIDATION_ERROR', `Unsupported characters in ${fieldName}`, {
        fieldName,
        segment,
      });
    }
  }
  return segments;
}

function validateCompanyIdToken(rawCompanyId: string): void {
  if (typeof rawCompanyId !== 'string' || !SAFE_COMPANY_ID_PATTERN.test(rawCompanyId)) {
    throw new OpcError('VALIDATION_ERROR', 'companyId contains invalid characters for artifact store', {
      companyId: rawCompanyId,
    });
  }
}

function validateSha256Hex(hash: string, fieldName: string): string {
  if (typeof hash !== 'string' || !SHA256_HEX_PATTERN.test(hash)) {
    throw new OpcError(
      'VALIDATION_ERROR',
      `${fieldName} must be a 64-character lowercase SHA-256 hex digest`,
      { fieldName, value: hash },
    );
  }
  return hash;
}

function toByteBuffer(bytes: Uint8Array | string): Buffer {
  if (typeof bytes === 'string') {
    return Buffer.from(bytes, 'utf8');
  }
  if (bytes instanceof Uint8Array) {
    return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  }
  throw new OpcError('VALIDATION_ERROR', 'Artifact bytes must be a Uint8Array or string');
}

async function ensureSafeContainedDirectory(
  realRoot: string,
  segments: readonly string[],
): Promise<string> {
  let cursor = realRoot;
  for (const segment of segments) {
    cursor = join(cursor, segment);
    try {
      await mkdir(cursor);
    } catch (error: unknown) {
      if (!isErrnoException(error) || error.code !== 'EEXIST') {
        throw error;
      }
    }
    const stat = await lstat(cursor);
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      throw new OpcError('VALIDATION_ERROR', 'Refusing symlink or non-directory inside artifact store', {
        segment,
      });
    }
    const realCursor = await realpath(cursor);
    if (!isStrictlyInsideDir(realRoot, realCursor)) {
      throw new OpcError('VALIDATION_ERROR', 'Artifact directory escapes store root', {
        segment,
      });
    }
  }
  return cursor;
}

async function resolveSafeExistingFile(
  realRoot: string,
  segments: readonly string[],
  storageRef: string,
): Promise<string> {
  let cursor = realRoot;
  for (let i = 0; i < segments.length; i++) {
    const segment = segments[i]!;
    cursor = join(cursor, segment);

    let entryStat: Stats;
    try {
      entryStat = await lstat(cursor);
    } catch (error: unknown) {
      if (isErrnoException(error) && error.code === 'ENOENT') {
        throw new OpcError('VALIDATION_ERROR', `Artifact file does not exist: ${storageRef}`, {
          storageRef,
        });
      }
      throw error;
    }

    if (entryStat.isSymbolicLink()) {
      throw new OpcError('VALIDATION_ERROR', `Refusing symlink in artifact storageRef: ${storageRef}`, {
        storageRef,
        segment,
      });
    }

    const isLeaf = i === segments.length - 1;
    if (!isLeaf && !entryStat.isDirectory()) {
      throw new OpcError(
        'VALIDATION_ERROR',
        `Expected directory segment in artifact storageRef: ${storageRef}`,
        { storageRef, segment },
      );
    }
    if (isLeaf && !entryStat.isFile()) {
      throw new OpcError(
        'VALIDATION_ERROR',
        `Artifact storageRef is not a regular file: ${storageRef}`,
        { storageRef },
      );
    }
  }

  const realTarget = await realpath(cursor);
  if (!isStrictlyInsideDir(realRoot, realTarget)) {
    throw new OpcError('VALIDATION_ERROR', `Artifact storageRef escapes store root: ${storageRef}`, {
      storageRef,
    });
  }

  const targetStat = await lstat(realTarget);
  if (targetStat.isSymbolicLink() || !targetStat.isFile()) {
    throw new OpcError(
      'VALIDATION_ERROR',
      `Artifact target is not a safe regular file: ${storageRef}`,
      { storageRef },
    );
  }

  return realTarget;
}

async function resolveSafeRootDir(
  rootDir: string,
  createIfMissing: boolean,
  storageRef?: string,
): Promise<string> {
  let rootStat: Stats;
  try {
    rootStat = await lstat(rootDir);
  } catch (error: unknown) {
    if (!isErrnoException(error) || error.code !== 'ENOENT') {
      throw error;
    }
    if (!createIfMissing) {
      throw new OpcError('VALIDATION_ERROR', 'Artifact store root directory does not exist', {
        storageRef,
      });
    }
    await mkdir(rootDir, { recursive: true });
    rootStat = await lstat(rootDir);
  }
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    throw new OpcError('VALIDATION_ERROR', 'Artifact store root is not a safe directory');
  }
  return await realpath(rootDir);
}

/**
 * Local content-addressed SHA-256 artifact store.
 * Writes stage to `.staging/` and atomically rename into `blobs/<sha256[0..2]>/<sha256>`.
 * Reads enforce strict relative-path containment, reject symlinks/junctions, and re-verify SHA-256.
 */
export class LocalArtifactStore {
  readonly rootDir: string;

  constructor(rootDir: string) {
    if (typeof rootDir !== 'string' || rootDir.trim().length === 0 || rootDir.includes('\0')) {
      throw new OpcError('VALIDATION_ERROR', 'LocalArtifactStore rootDir must be a non-empty path');
    }
    this.rootDir = resolve(rootDir);
  }

  async writeContent(input: WriteArtifactContentInput): Promise<StoredArtifactReceipt> {
    validateCompanyIdToken(input.companyId);
    validateRelativeSegments(input.logicalId, 'logicalId');

    const payload = toByteBuffer(input.bytes);
    const contentHash = createHash('sha256').update(payload).digest('hex');
    const prefix = contentHash.slice(0, 2);
    const storageRef = `blobs/${prefix}/${contentHash}`;

    const realRoot = await resolveSafeRootDir(this.rootDir, true);

    const stagingDir = await ensureSafeContainedDirectory(realRoot, ['.staging']);
    const blobDir = await ensureSafeContainedDirectory(realRoot, ['blobs', prefix]);
    const blobPath = join(blobDir, contentHash);

    const existingStat = await lstat(blobPath).catch((error: unknown) => {
      if (isErrnoException(error) && error.code === 'ENOENT') {
        return null;
      }
      throw error;
    });

    if (existingStat !== null) {
      if (existingStat.isSymbolicLink() || !existingStat.isFile()) {
        throw new OpcError('VALIDATION_ERROR', 'Refusing symlink or non-file at existing blob path', {
          storageRef,
        });
      }
      const existingData = await readFile(blobPath);
      const existingHash = createHash('sha256').update(existingData).digest('hex');
      if (existingHash !== contentHash) {
        throw new OpcError(
          'VALIDATION_ERROR',
          'Artifact content hash mismatch (tampering detected)',
          {
            storageRef,
            expectedContentHash: contentHash,
            actualContentHash: existingHash,
          },
        );
      }
      return {
        storageRef,
        contentHash,
        byteLength: payload.byteLength,
      };
    }

    const tempPath = join(stagingDir, `${contentHash}-${randomUUID()}.tmp`);
    try {
      await writeFile(tempPath, payload, { flag: 'wx' });
      try {
        await rename(tempPath, blobPath);
      } catch (renameErr: unknown) {
        // Handle concurrent write of the exact same content hash cleanly.
        const racedStat = await lstat(blobPath).catch(() => null);
        if (racedStat !== null && !racedStat.isSymbolicLink() && racedStat.isFile()) {
          const racedBytes = await readFile(blobPath);
          const racedHash = createHash('sha256').update(racedBytes).digest('hex');
          if (racedHash === contentHash) {
            return {
              storageRef,
              contentHash,
              byteLength: payload.byteLength,
            };
          }
        }
        throw renameErr;
      }
    } finally {
      await rm(tempPath, { force: true }).catch(() => undefined);
    }

    return {
      storageRef,
      contentHash,
      byteLength: payload.byteLength,
    };
  }

  async readVerified(storageRef: string, expectedContentHash: string): Promise<Uint8Array> {
    const validExpectedHash = validateSha256Hex(expectedContentHash, 'expectedContentHash');
    const segments = validateRelativeSegments(storageRef, 'storageRef');

    const realRoot = await resolveSafeRootDir(this.rootDir, false, storageRef);
    const safeTarget = await resolveSafeExistingFile(realRoot, segments, storageRef);
    const data = await readFile(safeTarget);
    const actualHash = createHash('sha256').update(data).digest('hex');

    if (actualHash !== validExpectedHash) {
      throw new OpcError(
        'VALIDATION_ERROR',
        'Artifact content hash mismatch (tampering detected)',
        {
          storageRef,
          expectedContentHash: validExpectedHash,
          actualContentHash: actualHash,
        },
      );
    }

    return new Uint8Array(data);
  }
}
