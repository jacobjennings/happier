import { createHash, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';

import { configuration } from '@/configuration';
import { resolveSessionControlSocketConnectTimeoutMs } from '@/session/transport/shared/sessionTimeouts';
import { withJsonOwnerFileLock } from '@/utils/fs/jsonOwnerFileLock';
import { writeJsonAtomic } from '@/utils/fs/writeJsonAtomic';

const PublisherConnectionSchema = z.object({
  connectionId: z.string(),
  pid: z.number().int().positive(),
  processInstanceFingerprint: z.string().nullable(),
  publisherGeneration: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER).optional(),
});

type PublisherConnection = z.infer<typeof PublisherConnectionSchema>;
type FenceLocation = Readonly<{ sessionId: string; happyHomeDir?: string }>;
type ConnectionAttempt = FenceLocation & Omit<PublisherConnection, 'publisherGeneration'>;

async function withPublisherConnection<T>(
  input: FenceLocation,
  effect: (path: string) => Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  const sessionId = input.sessionId.trim();
  if (!sessionId) throw new Error('Missing session id for publisher stop fence');
  const sessionKey = createHash('sha256').update(sessionId).digest('hex');
  // Lock recovery scans sibling artifacts. Keep that work local to this Session.
  const directory = join(input.happyHomeDir ?? configuration.happyHomeDir, 'tmp', 'session-publishers', sessionKey);
  return await withJsonOwnerFileLock({
    lockPath: join(directory, 'stop.lock'),
    timeoutMs: resolveSessionControlSocketConnectTimeoutMs(),
    staleAfterMs: 30_000,
    errorCode: 'SESSION_PUBLISHER_STOP_FENCE_LOCK_TIMEOUT',
    signal,
  }, () => effect(join(directory, 'binding.json')));
}

async function readPublisherConnection(path: string): Promise<PublisherConnection | null> {
  const raw = await readFile(path, 'utf8').catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
  return raw === null ? null : PublisherConnectionSchema.parse(JSON.parse(raw));
}

/** Retire the previous connection's signal authority before opening a socket. */
export async function beginSessionPublisherConnection(
  input: FenceLocation & Pick<PublisherConnection, 'pid' | 'processInstanceFingerprint'>,
  signal?: AbortSignal,
): Promise<ConnectionAttempt> {
  const connection = {
    connectionId: randomUUID(),
    pid: input.pid,
    processInstanceFingerprint: input.processInstanceFingerprint,
  };
  await withPublisherConnection(input, async (path) => {
    signal?.throwIfAborted();
    await writeJsonAtomic(path, connection);
  }, signal);
  return { ...input, ...connection };
}

export async function bindSessionPublisherConnection(
  attempt: ConnectionAttempt,
  publisherGeneration: number,
  signal?: AbortSignal,
): Promise<void> {
  await withPublisherConnection(attempt, async (path) => {
    const current = await readPublisherConnection(path);
    signal?.throwIfAborted();
    if (current?.connectionId !== attempt.connectionId) return;
    if ((current.publisherGeneration ?? 0) >= publisherGeneration) return;
    await writeJsonAtomic(path, { ...current, publisherGeneration });
  }, signal);
}

export type PublisherStopFenceRefusal = 'publisher_generation_unattested' | 'publisher_generation_mismatch';

/**
 * Reconnect and the destructive local effect use the same lock. A generation
 * report from an earlier socket cannot renew its authority. A terminal effect
 * uses the same proof after runner exit, even after daemon tracking is removed.
 */
export async function withSessionPublisherStopFence<T>(
  input: FenceLocation & Readonly<{
    pid: number;
    processInstanceFingerprint?: string;
    expectedPublisherGeneration: number;
  }>,
  effect: () => Promise<T>,
): Promise<{ ok: true; value: T } | { ok: false; reason: PublisherStopFenceRefusal }> {
  return await withPublisherConnection(input, async (path) => {
    const connection = await readPublisherConnection(path);
    if (connection?.publisherGeneration !== undefined
        && connection.publisherGeneration !== input.expectedPublisherGeneration) {
      return { ok: false, reason: 'publisher_generation_mismatch' } as const;
    }
    if (connection?.publisherGeneration === undefined || !input.processInstanceFingerprint
        || connection.pid !== input.pid || connection.processInstanceFingerprint !== input.processInstanceFingerprint) {
      return { ok: false, reason: 'publisher_generation_unattested' } as const;
    }
    return { ok: true, value: await effect() } as const;
  });
}
