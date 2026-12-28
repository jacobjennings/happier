import { rm } from 'node:fs/promises';

import { logger } from '@/ui/logger';

export type PendingPathCleanupTarget = Readonly<{
  path: string;
  cleanupAttempts?: number;
  lastCleanupError?: unknown;
}>;

export type PendingPathCleanupRetryExhaustedEvent<TTarget extends PendingPathCleanupTarget> = Readonly<{
  key: string;
  path: string;
  attempts: number;
  error: unknown;
  target: TTarget;
}>;

type RemovePath = (path: string, options: Readonly<{ recursive: true; force: true }>) => Promise<void>;
type BeforeRemovePath<TTarget extends PendingPathCleanupTarget> = (target: TTarget) => Promise<void>;

type InFlightKeyOperation = {
  settled: Promise<void>;
  resolveSettled: () => void;
  removal: Promise<void> | null;
  outcome: 'pending' | 'removed' | 'failed' | 'kept' | 'dropped';
  error?: unknown;
};

function createInFlightKeyOperation(): InFlightKeyOperation {
  let resolveSettled!: () => void;
  const settled = new Promise<void>((resolve) => {
    resolveSettled = resolve;
  });
  return {
    settled,
    resolveSettled,
    removal: null,
    outcome: 'pending',
  };
}

function normalizeMaxCleanupRetries(value: number | undefined): number {
  return Math.max(0, Math.trunc(value ?? 3));
}

function defaultRetryExhaustedLog<TTarget extends PendingPathCleanupTarget>(
  event: PendingPathCleanupRetryExhaustedEvent<TTarget>,
): void {
  logger.debug('[DAEMON RUN] Connected-service cleanup target abandoned after retry exhaustion', {
    key: event.key,
    path: event.path,
    attempts: event.attempts,
    error: event.error,
  });
}

export function createPendingPathCleanupQueue<TTarget extends PendingPathCleanupTarget>(
  deps: Readonly<{
    maxCleanupRetries?: number;
    removePath?: RemovePath;
    beforeRemove?: BeforeRemovePath<TTarget>;
    onRetryExhausted?: (event: PendingPathCleanupRetryExhaustedEvent<TTarget>) => void;
  }> = {},
): Readonly<{
  setPending(key: string, target: TTarget): void;
  deletePending(key: string): void;
  removeNow(key: string, target: TTarget): Promise<void>;
  drainPending<TResult>(input: Readonly<{
    shouldKeepPending(target: TTarget): boolean | Promise<boolean>;
    shouldDropPending?: (target: TTarget) => boolean | Promise<boolean>;
    toCleanedResult(target: TTarget): TResult;
  }>): Promise<ReadonlyArray<TResult>>;
}> {
  const pendingTargetsByKey = new Map<string, TTarget>();
  // Claim targets by key before any async predicate or removal await so independent cleanup entry
  // points (child-exit drains, periodic cleanup loops, startup reconciliation) never process the
  // same pending target concurrently.
  const inFlightByKey = new Map<string, InFlightKeyOperation>();
  const maxCleanupRetries = normalizeMaxCleanupRetries(deps.maxCleanupRetries);
  const removePath = deps.removePath ?? rm;
  const beforeRemove = deps.beforeRemove;
  const onRetryExhausted = deps.onRetryExhausted ?? defaultRetryExhaustedLog<TTarget>;

  function emitRetryExhausted(key: string, target: TTarget): void {
    onRetryExhausted({
      key,
      path: target.path,
      attempts: target.cleanupAttempts ?? 0,
      error: target.lastCleanupError,
      target,
    });
  }

  async function runRemoval(key: string, target: TTarget): Promise<void> {
    const previousPending = pendingTargetsByKey.get(key);
    try {
      await beforeRemove?.(target);
      await removePath(target.path, { recursive: true, force: true });
      if (pendingTargetsByKey.get(key) === previousPending) {
        pendingTargetsByKey.delete(key);
      }
    } catch (error) {
      const nextTarget = {
        ...target,
        cleanupAttempts: (target.cleanupAttempts ?? 0) + 1,
        lastCleanupError: error,
      };
      if (nextTarget.cleanupAttempts >= maxCleanupRetries) {
        if (pendingTargetsByKey.get(key) === previousPending) {
          pendingTargetsByKey.delete(key);
        }
        emitRetryExhausted(key, nextTarget);
      } else if (pendingTargetsByKey.get(key) === previousPending) {
        pendingTargetsByKey.set(key, nextTarget);
      }
      throw error;
    }
  }

  async function removeNow(key: string, target: TTarget): Promise<void> {
    while (true) {
      const existing = inFlightByKey.get(key);
      if (existing) {
        if (existing.removal) {
          return await existing.removal;
        }
        await existing.settled;
        if (existing.outcome === 'removed') return;
        if (existing.outcome === 'failed') throw existing.error;
        continue;
      }

      const operation = createInFlightKeyOperation();
      const removal = runRemoval(key, target).then(
        () => {
          operation.outcome = 'removed';
        },
        (error) => {
          operation.outcome = 'failed';
          operation.error = error;
          throw error;
        },
      );
      operation.removal = removal;
      inFlightByKey.set(key, operation);
      try {
        await removal;
      } finally {
        if (inFlightByKey.get(key) === operation) {
          inFlightByKey.delete(key);
        }
        operation.resolveSettled();
      }
      return;
    }
  }

  async function drainPending<TResult>(input: Readonly<{
    shouldKeepPending(target: TTarget): boolean | Promise<boolean>;
    shouldDropPending?: (target: TTarget) => boolean | Promise<boolean>;
    toCleanedResult(target: TTarget): TResult;
  }>): Promise<ReadonlyArray<TResult>> {
    const cleaned: TResult[] = [];
    for (const [key, target] of Array.from(pendingTargetsByKey.entries())) {
      if (inFlightByKey.has(key)) continue;
      if (pendingTargetsByKey.get(key) !== target) continue;
      if (target.cleanupAttempts !== undefined && target.cleanupAttempts >= maxCleanupRetries) {
        pendingTargetsByKey.delete(key);
        emitRetryExhausted(key, target);
        continue;
      }

      const operation = createInFlightKeyOperation();
      inFlightByKey.set(key, operation);
      try {
        if (input.shouldDropPending && await input.shouldDropPending(target)) {
          if (pendingTargetsByKey.get(key) === target) {
            pendingTargetsByKey.delete(key);
          }
          operation.outcome = 'dropped';
          continue;
        }
        if (await input.shouldKeepPending(target)) {
          operation.outcome = 'kept';
          continue;
        }
        if (pendingTargetsByKey.get(key) !== target) {
          operation.outcome = 'kept';
          continue;
        }
        const removal = runRemoval(key, target).then(
          () => {
            operation.outcome = 'removed';
          },
          (error) => {
            operation.outcome = 'failed';
            operation.error = error;
            throw error;
          },
        );
        operation.removal = removal;
        await removal;
        cleaned.push(input.toCleanedResult(target));
      } finally {
        if (inFlightByKey.get(key) === operation) {
          inFlightByKey.delete(key);
        }
        operation.resolveSettled();
      }
    }
    return cleaned;
  }

  return {
    setPending: (key, target) => {
      pendingTargetsByKey.set(key, target);
    },
    deletePending: (key) => {
      pendingTargetsByKey.delete(key);
    },
    removeNow,
    drainPending,
  };
}
