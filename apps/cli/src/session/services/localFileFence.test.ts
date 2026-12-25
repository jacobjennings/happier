import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import {
  LOCAL_FILE_FENCE_HASH_CHUNK_BYTES,
  parseLocalFileFence,
  verifyLocalFileFence,
} from './localFileFence';

function buildFenceRaw(dbPath: string, walPath: string): string {
  const hashFile = (filePath: string, size: number): string => {
    const data = fs.readFileSync(filePath);
    const hash = createHash('sha256');
    if (size <= 2 * LOCAL_FILE_FENCE_HASH_CHUNK_BYTES) {
      hash.update(data);
    } else {
      hash.update(data.subarray(0, LOCAL_FILE_FENCE_HASH_CHUNK_BYTES));
      hash.update(data.subarray(size - LOCAL_FILE_FENCE_HASH_CHUNK_BYTES));
    }
    return hash.digest('hex');
  };

  const entryFor = (filePath: string) => {
    if (!fs.existsSync(filePath)) {
      return { exists: false, path: filePath };
    }
    const stat = fs.statSync(filePath, { bigint: true });
    return {
      ctimeNs: stat.ctimeNs.toString(),
      dev: stat.dev.toString(),
      exists: true,
      headTailSha256: hashFile(filePath, Number(stat.size)),
      ino: stat.ino.toString(),
      mtimeNs: stat.mtimeNs.toString(),
      path: filePath,
      size: stat.size.toString(),
    };
  };

  return JSON.stringify({
    database: dbPath,
    files: [entryFor(dbPath), entryFor(walPath)],
    kind: 'agy-conversation',
  });
}

describe('localFileFence', () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  function makeTempDir(): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'happier-local-fence-'));
    tempDirs.push(dir);
    return dir;
  }

  it('verifies unchanged database and absent WAL without creating sidecar files', () => {
    const dir = makeTempDir();
    const dbPath = path.join(dir, 'own.db');
    const walPath = `${dbPath}-wal`;
    fs.writeFileSync(dbPath, 'initial-sqlite-bytes');

    const raw = buildFenceRaw(dbPath, walPath);
    const parsed = parseLocalFileFence(raw);
    expect(parsed).not.toBeNull();
    expect(verifyLocalFileFence(parsed!)).toEqual({
      status: 'ok',
      digest: createHash('sha256').update(raw, 'utf8').digest('hex'),
    });
    expect(fs.readdirSync(dir)).toEqual(['own.db']);
  });

  it('detects WAL creation and WAL removal after the final sample', () => {
    const dir = makeTempDir();
    const dbPath = path.join(dir, 'own.db');
    const walPath = `${dbPath}-wal`;
    fs.writeFileSync(dbPath, 'initial-sqlite-bytes');

    const parsedWithoutWal = parseLocalFileFence(buildFenceRaw(dbPath, walPath))!;
    fs.writeFileSync(walPath, 'wal-frame-1');
    expect(verifyLocalFileFence(parsedWithoutWal).status).toBe('changed');

    const parsedWithWal = parseLocalFileFence(buildFenceRaw(dbPath, walPath))!;
    expect(verifyLocalFileFence(parsedWithWal).status).toBe('ok');
    fs.unlinkSync(walPath);
    expect(verifyLocalFileFence(parsedWithWal).status).toBe('changed');
  });

  it('detects content changes in large files via head/tail hashing even when size is unchanged', () => {
    const dir = makeTempDir();
    const dbPath = path.join(dir, 'large.db');
    const walPath = `${dbPath}-wal`;
    const buf = Buffer.alloc(3 * LOCAL_FILE_FENCE_HASH_CHUNK_BYTES, 0x41);
    fs.writeFileSync(dbPath, buf);

    const parsed = parseLocalFileFence(buildFenceRaw(dbPath, walPath))!;
    expect(verifyLocalFileFence(parsed).status).toBe('ok');

    buf[buf.length - 1] = 0x42;
    fs.writeFileSync(dbPath, buf);
    expect(verifyLocalFileFence(parsed).status).toBe('changed');
  });

  it('reports unverifiable when the fenced database file disappears', () => {
    const dir = makeTempDir();
    const dbPath = path.join(dir, 'own.db');
    const walPath = `${dbPath}-wal`;
    fs.writeFileSync(dbPath, 'initial-sqlite-bytes');

    const parsed = parseLocalFileFence(buildFenceRaw(dbPath, walPath))!;
    fs.unlinkSync(dbPath);
    expect(verifyLocalFileFence(parsed).status).toBe('unverifiable');
  });

  it('rejects invalid fence payloads', () => {
    expect(parseLocalFileFence('not-json')).toBeNull();
    expect(parseLocalFileFence(JSON.stringify({ kind: 'wrong', database: '/tmp/a.db', files: [] }))).toBeNull();
    expect(parseLocalFileFence(JSON.stringify({
      kind: 'agy-conversation',
      database: 'relative.db',
      files: [],
    }))).toBeNull();
  });
});
