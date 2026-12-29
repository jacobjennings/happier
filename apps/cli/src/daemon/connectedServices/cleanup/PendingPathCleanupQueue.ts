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

export type PendingPathCleanupDecision = 'remove' | 'keep' | 'drop';

type DecideCleanup<TTarget> = (
  target: TTarget,
  isPending: boolean,
) => PendingPathCleanupDecision | Promise<PendingPathCleanupDecision>;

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
  processTarget(key: string, target: TTarget, decide: DecideCleanup<TTarget>): Promise<PendingPathCleanupDecision>;
  drainPending<TResult>(input: Readonly<{
    decide: DecideCleanup<TTarget>;
    toCleanedResult(target: TTarget): TResult;
  }>): Promise<ReadonlyArray<TResult>>;
}> {
  const pendingTargetsByKey = new Map<string, TTarget>();
  const inFlightByKey = new Map<string, Promise<PendingPathCleanupDecision>>();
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
    try {
      await beforeRemove?.(target);
      await removePath(target.path, { recursive: true, force: true });
    } catch (error) {
      const nextTarget = {
        ...target,
        cleanupAttempts: (target.cleanupAttempts ?? 0) + 1,
        lastCleanupError: error,
      };
      if (nextTarget.cleanupAttempts >= maxCleanupRetries) {
        pendingTargetsByKey.delete(key);
        emitRetryExhausted(key, nextTarget);
      } else {
        pendingTargetsByKey.set(key, nextTarget);
      }
      throw error;
    }
  }

  function processTarget(
    key: string,
    candidate: TTarget,
    decide: DecideCleanup<TTarget>,
  ): Promise<PendingPathCleanupDecision> {
    const active = inFlightByKey.get(key);
    if (active) return active;

    const pending = pendingTargetsByKey.get(key);
    const target = pending ?? candidate;
    // Publish the operation before reading eligibility. Every caller for this key
    // shares the decision and its result, including a decision to keep the home.
    const operation = Promise.resolve().then(async () => {
      if (target.cleanupAttempts !== undefined && target.cleanupAttempts >= maxCleanupRetries) {
        pendingTargetsByKey.delete(key);
        emitRetryExhausted(key, target);
        return 'drop' as const;
      }

      const decision = await decide(target, pending !== undefined);
      if (decision === 'keep') {
        pendingTargetsByKey.set(key, target);
        return decision;
      }
      if (decision === 'remove') await runRemoval(key, target);
      pendingTargetsByKey.delete(key);
      return decision;
    }).finally(() => {
      inFlightByKey.delete(key);
    });
    inFlightByKey.set(key, operation);
    return operation;
  }

  async function drainPending<TResult>(input: Readonly<{
    decide: DecideCleanup<TTarget>;
    toCleanedResult(target: TTarget): TResult;
  }>): Promise<ReadonlyArray<TResult>> {
    const cleaned: TResult[] = [];
    for (const [key, target] of Array.from(pendingTargetsByKey.entries())) {
      if (inFlightByKey.has(key)) continue;
      if (pendingTargetsByKey.get(key) !== target) continue;
      if (await processTarget(key, target, input.decide) === 'remove') {
        cleaned.push(input.toCleanedResult(target));
      }
    }
    return cleaned;
  }

  return { processTarget, drainPending };
}
