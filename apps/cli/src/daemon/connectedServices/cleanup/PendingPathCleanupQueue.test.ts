import { describe, expect, it } from 'vitest';

import { createPendingPathCleanupQueue } from './PendingPathCleanupQueue';

describe('createPendingPathCleanupQueue', () => {
  it('keeps pending targets while retained and removes them once eligible', async () => {
    const removedPaths: string[] = [];
    const queue = createPendingPathCleanupQueue({
      removePath: async (path) => {
        removedPaths.push(path);
      },
    });

    queue.setPending('target-1', { path: '/tmp/target-1' });

    await expect(queue.drainPending({
      shouldKeepPending: async () => true,
      toCleanedResult: (target) => ({ cleaned: true as const, path: target.path }),
    })).resolves.toEqual([]);
    expect(removedPaths).toEqual([]);

    await expect(queue.drainPending({
      shouldKeepPending: async () => false,
      toCleanedResult: (target) => ({ cleaned: true as const, path: target.path }),
    })).resolves.toEqual([{ cleaned: true, path: '/tmp/target-1' }]);
    expect(removedPaths).toEqual(['/tmp/target-1']);
  });

  it('logs retry exhaustion before dropping a repeatedly failing target', async () => {
    const terminalDiagnostics: Array<Readonly<{ key: string; path: string; attempts: number; error: unknown }>> = [];
    let removeAttempts = 0;
    const queue = createPendingPathCleanupQueue({
      maxCleanupRetries: 2,
      removePath: async () => {
        removeAttempts += 1;
        throw Object.assign(new Error('busy'), { code: 'EBUSY' });
      },
      onRetryExhausted: (event) => {
        terminalDiagnostics.push(event);
      },
    });

    await expect(queue.removeNow('target-1', { path: '/tmp/target-1' })).rejects.toMatchObject({ code: 'EBUSY' });
    await expect(queue.drainPending({
      shouldKeepPending: async () => false,
      toCleanedResult: (target) => ({ cleaned: true as const, path: target.path }),
    })).rejects.toMatchObject({ code: 'EBUSY' });
    await expect(queue.drainPending({
      shouldKeepPending: async () => false,
      toCleanedResult: (target) => ({ cleaned: true as const, path: target.path }),
    })).resolves.toEqual([]);

    expect(removeAttempts).toBe(2);
    expect(terminalDiagnostics).toEqual([
      expect.objectContaining({
        key: 'target-1',
        path: '/tmp/target-1',
        attempts: 2,
        error: expect.objectContaining({ code: 'EBUSY' }),
      }),
    ]);
  });

  it('claims pending targets before async predicate awaits so concurrent drains do not process the same key twice', async () => {
    let releaseTarget1Drop!: () => void;
    const target1DropGate = new Promise<void>((resolve) => { releaseTarget1Drop = resolve; });
    const dropChecks: string[] = [];
    const removedPaths: string[] = [];
    const queue = createPendingPathCleanupQueue({
      removePath: async (path) => {
        removedPaths.push(path);
      },
    });

    queue.setPending('target-1', { path: '/tmp/target-1' });
    queue.setPending('target-2', { path: '/tmp/target-2' });

    const firstDrain = queue.drainPending({
      shouldDropPending: async (target) => {
        dropChecks.push(target.path);
        if (target.path === '/tmp/target-1') {
          await target1DropGate;
        }
        return false;
      },
      shouldKeepPending: () => false,
      toCleanedResult: (target) => ({ cleaned: true as const, path: target.path }),
    });

    // While firstDrain is awaiting shouldDropPending for target-1, secondDrain skips target-1
    // and immediately processes the unclaimed target-2 without racing target-1.
    const secondDrain = queue.drainPending({
      shouldDropPending: async (target) => {
        dropChecks.push(target.path);
        return false;
      },
      shouldKeepPending: () => false,
      toCleanedResult: (target) => ({ cleaned: true as const, path: target.path }),
    });

    await expect(secondDrain).resolves.toEqual([{ cleaned: true, path: '/tmp/target-2' }]);
    expect(dropChecks).toEqual(['/tmp/target-1', '/tmp/target-2']);
    expect(removedPaths).toEqual(['/tmp/target-2']);

    releaseTarget1Drop();
    await expect(firstDrain).resolves.toEqual([{ cleaned: true, path: '/tmp/target-1' }]);
    expect(dropChecks).toEqual(['/tmp/target-1', '/tmp/target-2']);
    expect(removedPaths).toEqual(['/tmp/target-2', '/tmp/target-1']);
  });

  it('serializes and coalesces overlapping drainPending and removeNow calls for the same key', async () => {
    let releaseBeforeRemove!: () => void;
    const beforeRemoveGate = new Promise<void>((resolve) => { releaseBeforeRemove = resolve; });
    let beforeRemoveCalls = 0;
    let removePathCalls = 0;
    const queue = createPendingPathCleanupQueue({
      beforeRemove: async () => {
        beforeRemoveCalls += 1;
        await beforeRemoveGate;
      },
      removePath: async () => {
        removePathCalls += 1;
      },
    });

    queue.setPending('target-1', { path: '/tmp/target-1' });

    const drain = queue.drainPending({
      shouldKeepPending: () => false,
      toCleanedResult: (target) => ({ cleaned: true as const, path: target.path }),
    });
    await Promise.resolve();

    const directRemove = queue.removeNow('target-1', { path: '/tmp/target-1' });
    const secondDrain = queue.drainPending({
      shouldKeepPending: () => false,
      toCleanedResult: (target) => ({ cleaned: true as const, path: target.path }),
    });

    expect(beforeRemoveCalls).toBe(1);
    expect(removePathCalls).toBe(0);
    await expect(secondDrain).resolves.toEqual([]);

    releaseBeforeRemove();
    await expect(drain).resolves.toEqual([{ cleaned: true, path: '/tmp/target-1' }]);
    await expect(directRemove).resolves.toBeUndefined();
    expect(beforeRemoveCalls).toBe(1);
    expect(removePathCalls).toBe(1);
  });

  it('coalesces overlapping removeNow calls onto one attempt and retry count on failure', async () => {
    let releaseRemove!: () => void;
    const removeGate = new Promise<void>((resolve) => { releaseRemove = resolve; });
    let removeAttempts = 0;
    const queue = createPendingPathCleanupQueue({
      maxCleanupRetries: 2,
      removePath: async () => {
        removeAttempts += 1;
        await removeGate;
        throw Object.assign(new Error('busy'), { code: 'EBUSY' });
      },
    });

    const first = queue.removeNow('target-1', { path: '/tmp/target-1' });
    const second = queue.removeNow('target-1', { path: '/tmp/target-1' });
    await Promise.resolve();
    expect(removeAttempts).toBe(1);

    releaseRemove();
    await expect(first).rejects.toMatchObject({ code: 'EBUSY' });
    await expect(second).rejects.toMatchObject({ code: 'EBUSY' });
    expect(removeAttempts).toBe(1);
  });
});
