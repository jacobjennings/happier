import { describe, expect, it } from 'vitest';

import {
  createPendingPathCleanupQueue,
  type PendingPathCleanupDecision,
  type PendingPathCleanupTarget,
} from './PendingPathCleanupQueue';

describe('createPendingPathCleanupQueue', () => {
  it.each(['keep', 'drop', 'remove'] as const)(
    'shares the active %s decision across concurrent callers without re-evaluating or duplicating removal',
    async (decision) => {
      let releaseDecision!: () => void;
      const decisionGate = new Promise<void>((resolve) => {
        releaseDecision = resolve;
      });
      let decideCalls = 0;
      let removeCalls = 0;

      const queue = createPendingPathCleanupQueue<PendingPathCleanupTarget>({
        removePath: async () => {
          removeCalls += 1;
        },
      });

      const target = { path: '/tmp/home-a' };
      const first = queue.processTarget('home-a', target, async () => {
        decideCalls += 1;
        await decisionGate;
        return decision;
      });
      const second = queue.processTarget('home-a', target, async (): Promise<PendingPathCleanupDecision> => {
        decideCalls += 1;
        return 'remove';
      });

      expect(decideCalls).toBe(0);
      await Promise.resolve();
      expect(decideCalls).toBe(1);
      expect(removeCalls).toBe(0);

      releaseDecision();
      await expect(Promise.all([first, second])).resolves.toEqual([decision, decision]);
      expect(decideCalls).toBe(1);
      expect(removeCalls).toBe(decision === 'remove' ? 1 : 0);

      // Verify post-decision pending state: only 'keep' leaves the target queued.
      let drainDecideCalls = 0;
      const drained = await queue.drainPending({
        decide: () => {
          drainDecideCalls += 1;
          return 'remove';
        },
        toCleanedResult: (entry) => entry.path,
      });
      if (decision === 'keep') {
        expect(drainDecideCalls).toBe(1);
        expect(drained).toEqual(['/tmp/home-a']);
        expect(removeCalls).toBe(1);
      } else {
        expect(drainDecideCalls).toBe(0);
        expect(drained).toEqual([]);
      }
    },
  );

  it('skips claimed keys during drainPending while still cleaning unrelated pending keys', async () => {
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const removedPaths: string[] = [];

    const queue = createPendingPathCleanupQueue<PendingPathCleanupTarget>({
      removePath: async (path) => {
        removedPaths.push(path);
      },
    });

    await expect(queue.processTarget('home-a', { path: '/tmp/home-a' }, () => 'keep')).resolves.toBe('keep');
    await expect(queue.processTarget('home-b', { path: '/tmp/home-b' }, () => 'keep')).resolves.toBe('keep');

    const activeFirst = queue.processTarget(
      'home-a',
      { path: '/tmp/home-a' },
      async (): Promise<PendingPathCleanupDecision> => {
        await firstGate;
        return 'remove';
      },
    );

    const overlappingDrain = await queue.drainPending({
      decide: () => 'remove',
      toCleanedResult: (entry) => entry.path,
    });

    expect(overlappingDrain).toEqual(['/tmp/home-b']);
    expect(removedPaths).toEqual(['/tmp/home-b']);

    releaseFirst();
    await expect(activeFirst).resolves.toBe('remove');
    expect(removedPaths).toEqual(['/tmp/home-b', '/tmp/home-a']);
  });

  it('counts failed removal retries once across overlapping callers and drops when retries exhaust', async () => {
    let releaseRemove!: () => void;
    const removeGate = new Promise<void>((resolve) => {
      releaseRemove = resolve;
    });
    let removeAttempts = 0;
    const exhausted: number[] = [];

    const queue = createPendingPathCleanupQueue<PendingPathCleanupTarget>({
      maxCleanupRetries: 2,
      removePath: async () => {
        removeAttempts += 1;
        if (removeAttempts === 1) await removeGate;
        throw Object.assign(new Error('busy'), { code: 'EBUSY' });
      },
      onRetryExhausted: (event) => {
        exhausted.push(event.attempts);
      },
    });

    const target = { path: '/tmp/home-busy' };
    const first = queue.processTarget('home-busy', target, (): PendingPathCleanupDecision => 'remove');
    const second = queue.processTarget('home-busy', target, (): PendingPathCleanupDecision => 'remove');

    const settled = Promise.all([
      expect(first).rejects.toMatchObject({ code: 'EBUSY' }),
      expect(second).rejects.toMatchObject({ code: 'EBUSY' }),
    ]);
    releaseRemove();
    await settled;
    expect(removeAttempts).toBe(1);
    expect(exhausted).toEqual([]);

    await expect(queue.processTarget('home-busy', target, () => 'remove')).rejects.toMatchObject({ code: 'EBUSY' });
    expect(removeAttempts).toBe(2);
    expect(exhausted).toEqual([2]);

    await expect(queue.drainPending({
      decide: () => 'remove',
      toCleanedResult: (entry) => entry.path,
    })).resolves.toEqual([]);
    expect(removeAttempts).toBe(2);
  });
});
