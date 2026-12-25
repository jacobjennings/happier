import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const LOCAL_FILE_FENCE_HASH_CHUNK_BYTES = 65536;

export type LocalFileFenceEntry =
  | Readonly<{
      path: string;
      exists: false;
    }>
  | Readonly<{
      path: string;
      exists: true;
      dev: string;
      ino: string;
      mtimeNs: string;
      ctimeNs: string;
      size: string;
      headTailSha256: string;
    }>;

export type LocalFileFence = Readonly<{
  kind: 'agy-conversation';
  database: string;
  files: readonly LocalFileFenceEntry[];
  digest: string;
}>;

export type LocalFileFenceVerificationResult =
  | Readonly<{ status: 'ok'; digest: string }>
  | Readonly<{ status: 'changed'; detail: string }>
  | Readonly<{ status: 'unverifiable'; detail: string }>;

const UNSIGNED_INT_RE = /^\d+$/;
const SHA256_HEX_RE = /^[0-9a-f]{64}$/;

function isNonEmptyAbsolutePath(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && path.isAbsolute(value);
}

function isUnsignedIntString(value: unknown): value is string {
  return typeof value === 'string' && UNSIGNED_INT_RE.test(value);
}

export function parseLocalFileFence(raw: string): LocalFileFence | null {
  if (typeof raw !== 'string' || raw.length === 0) {
    return null;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return null;
  }
  const record = parsed as Record<string, unknown>;
  if (record.kind !== 'agy-conversation') {
    return null;
  }
  if (!isNonEmptyAbsolutePath(record.database)) {
    return null;
  }
  if (!Array.isArray(record.files) || record.files.length === 0 || record.files.length > 4) {
    return null;
  }

  const entries: LocalFileFenceEntry[] = [];
  let hasDatabaseEntry = false;
  for (const item of record.files) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      return null;
    }
    const entry = item as Record<string, unknown>;
    if (!isNonEmptyAbsolutePath(entry.path) || typeof entry.exists !== 'boolean') {
      return null;
    }
    if (!entry.exists) {
      entries.push({ path: entry.path, exists: false });
      continue;
    }
    if (
      !isUnsignedIntString(entry.dev)
      || !isUnsignedIntString(entry.ino)
      || !isUnsignedIntString(entry.mtimeNs)
      || !isUnsignedIntString(entry.ctimeNs)
      || !isUnsignedIntString(entry.size)
      || typeof entry.headTailSha256 !== 'string'
      || !SHA256_HEX_RE.test(entry.headTailSha256)
    ) {
      return null;
    }
    if (entry.path === record.database) {
      hasDatabaseEntry = true;
    }
    entries.push({
      path: entry.path,
      exists: true,
      dev: entry.dev,
      ino: entry.ino,
      mtimeNs: entry.mtimeNs,
      ctimeNs: entry.ctimeNs,
      size: entry.size,
      headTailSha256: entry.headTailSha256,
    });
  }

  if (!hasDatabaseEntry) {
    return null;
  }

  const digest = createHash('sha256').update(raw, 'utf8').digest('hex');
  return {
    kind: 'agy-conversation',
    database: record.database,
    files: entries,
    digest,
  };
}

function readChunk(fd: number, length: number, position: number): Buffer {
  const buffer = Buffer.allocUnsafe(length);
  let totalRead = 0;
  while (totalRead < length) {
    const bytesRead = fs.readSync(fd, buffer, totalRead, length - totalRead, position + totalRead);
    if (bytesRead <= 0) {
      break;
    }
    totalRead += bytesRead;
  }
  return totalRead === length ? buffer : buffer.subarray(0, totalRead);
}

function headTailSha256(filePath: string, size: number): string {
  const digest = createHash('sha256');
  const fd = fs.openSync(filePath, 'r');
  try {
    if (size <= 2 * LOCAL_FILE_FENCE_HASH_CHUNK_BYTES) {
      const buffer = Buffer.allocUnsafe(LOCAL_FILE_FENCE_HASH_CHUNK_BYTES);
      let position = 0;
      while (true) {
        const bytesRead = fs.readSync(fd, buffer, 0, buffer.length, position);
        if (bytesRead <= 0) {
          break;
        }
        digest.update(buffer.subarray(0, bytesRead));
        position += bytesRead;
      }
    } else {
      digest.update(readChunk(fd, LOCAL_FILE_FENCE_HASH_CHUNK_BYTES, 0));
      digest.update(
        readChunk(fd, LOCAL_FILE_FENCE_HASH_CHUNK_BYTES, size - LOCAL_FILE_FENCE_HASH_CHUNK_BYTES),
      );
    }
  } finally {
    fs.closeSync(fd);
  }
  return digest.digest('hex');
}

function sameStat(a: fs.BigIntStats, b: fs.BigIntStats): boolean {
  return (
    a.dev === b.dev
    && a.ino === b.ino
    && a.mtimeNs === b.mtimeNs
    && a.ctimeNs === b.ctimeNs
    && a.size === b.size
  );
}

function statMatchesEntry(
  stat: fs.BigIntStats,
  entry: Extract<LocalFileFenceEntry, { exists: true }>,
): boolean {
  return (
    stat.dev.toString() === entry.dev
    && stat.ino.toString() === entry.ino
    && stat.mtimeNs.toString() === entry.mtimeNs
    && stat.ctimeNs.toString() === entry.ctimeNs
    && stat.size.toString() === entry.size
  );
}

export function verifyLocalFileFence(fence: LocalFileFence): LocalFileFenceVerificationResult {
  for (const entry of fence.files) {
    let before: fs.BigIntStats;
    try {
      before = fs.statSync(entry.path, { bigint: true });
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | null)?.code;
      if (code === 'ENOENT' || code === 'ENOTDIR') {
        if (!entry.exists) {
          continue;
        }
        if (entry.path === fence.database) {
          return {
            status: 'unverifiable',
            detail: `fenced local conversation database ${entry.path} is no longer present`,
          };
        }
        return {
          status: 'changed',
          detail: `fenced local file ${entry.path} disappeared after final local sample`,
        };
      }
      const message = error instanceof Error ? error.message : String(error);
      return {
        status: 'unverifiable',
        detail: `could not stat fenced local file ${entry.path}: ${message}`,
      };
    }

    if (!entry.exists) {
      return {
        status: 'changed',
        detail: `fenced local file ${entry.path} appeared after final local sample`,
      };
    }

    if (!statMatchesEntry(before, entry)) {
      return {
        status: 'changed',
        detail: `fenced local file ${entry.path} stat metadata changed after final local sample`,
      };
    }

    const sizeNum = Number(before.size);
    if (!Number.isSafeInteger(sizeNum) || sizeNum < 0) {
      return {
        status: 'unverifiable',
        detail: `fenced local file ${entry.path} size ${before.size.toString()} is outside safe integer range`,
      };
    }

    let actualHash: string;
    try {
      actualHash = headTailSha256(entry.path, sizeNum);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | null)?.code;
      if (code === 'ENOENT' && entry.path !== fence.database) {
        return {
          status: 'changed',
          detail: `fenced local file ${entry.path} disappeared while verifying local fence`,
        };
      }
      const message = error instanceof Error ? error.message : String(error);
      return {
        status: 'unverifiable',
        detail: `could not read fenced local file ${entry.path}: ${message}`,
      };
    }

    let after: fs.BigIntStats;
    try {
      after = fs.statSync(entry.path, { bigint: true });
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | null)?.code;
      if (code === 'ENOENT' && entry.path !== fence.database) {
        return {
          status: 'changed',
          detail: `fenced local file ${entry.path} disappeared while verifying local fence`,
        };
      }
      const message = error instanceof Error ? error.message : String(error);
      return {
        status: 'unverifiable',
        detail: `could not re-stat fenced local file ${entry.path}: ${message}`,
      };
    }

    if (!sameStat(before, after)) {
      return {
        status: 'changed',
        detail: `fenced local file ${entry.path} changed while verifying local fence`,
      };
    }

    if (actualHash !== entry.headTailSha256) {
      return {
        status: 'changed',
        detail: `fenced local file ${entry.path} content changed after final local sample`,
      };
    }
  }

  return { status: 'ok', digest: fence.digest };
}
