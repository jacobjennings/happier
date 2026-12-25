import type { ConnectedServiceAccountSwitchDeferralCompletionOutcome } from '@happier-dev/protocol';

export type ConnectedServiceSwitchDeferralCompletionOutcome = ConnectedServiceAccountSwitchDeferralCompletionOutcome;

type ConnectedServiceSwitchDeferralPolicy =
  | 'defer_until_turn_boundary'
  | 'defer_until_idle';

type ConnectedServiceSwitchSource = 'manual' | 'automatic';

type ConnectedServiceSwitchDeferralCompletionReason =
  | 'completed_at_boundary'
  | 'aborted_after_timeout'
  | 'switch_cancelled'
  | 'session_terminated'
  | 'daemon_shutdown';

export type ConnectedServiceSwitchTarget = Readonly<{
  serviceId: string;
  profileId: string;
  groupId: string;
  generation: number;
}>;

export type ConnectedServiceTurnLifecycleEvent =
  | 'prompt_or_steer'
  | 'task_started'
  | 'assistant_message_end'
  | 'turn_cancelled';

type ConnectedServiceSwitchRequest = Readonly<{
  sessionId: string;
  policy: ConnectedServiceSwitchDeferralPolicy;
  source: ConnectedServiceSwitchSource;
  target: ConnectedServiceSwitchTarget;
  /**
   * Optional per-request deferral wait timeout:
   * - `undefined`: use the queue's default `timeoutMs` (forced-boundary escape hatch)
   * - `null`: wait for a true turn boundary (`assistant_message_end` / `turn_cancelled`) without
   *   forcing a mid-turn abort after a fixed timer (still bounded by session termination / daemon shutdown)
   * - positive number: explicit bounded deferral wait in ms
   */
  deferralTimeoutMs?: number | null;
  runSwitch: () => Promise<unknown>;
  resolveCompletionOutcome?: (result: unknown) => ConnectedServiceSwitchDeferralCompletionOutcome;
}>;

type ConnectedServiceSwitchDeferralQueueParams = Readonly<{
  timeoutMs: number;
  disableDeferral: boolean;
  emitSessionEvent?: (sessionId: string, event: unknown) => void;
  nowMs?: () => number;
}>;

type DeferredRequest = Readonly<{
  resolve: (result: unknown) => void;
  reject: (error: unknown) => void;
}>;

type PendingSwitch = {
  sessionId: string;
  policy: ConnectedServiceSwitchDeferralPolicy;
  source: ConnectedServiceSwitchSource;
  target: ConnectedServiceSwitchTarget;
  deferralTimeoutMs: number | null;
  runSwitch: () => Promise<unknown>;
  resolveCompletionOutcome?: (result: unknown) => ConnectedServiceSwitchDeferralCompletionOutcome;
  requestedAtMs: number;
  timer: ReturnType<typeof setTimeout> | null;
  requests: DeferredRequest[];
  settled: boolean;
  // Claimed synchronously when execution begins (before the runSwitch await) so a second terminal
  // turn event arriving during that await cannot re-invoke runSwitch on the same pending.
  executing: boolean;
};

const MAX_CLOSED_TURN_IDS = 64;

type SessionTurnState = {
  version: number;
  inFlight: boolean;
  activeTurnId: string | null;
  activeTurnRequiresCorrelation: boolean;
  closedTurnIds: Set<string>;
  lastEvent: ConnectedServiceTurnLifecycleEvent | null;
  hasProviderActivityThisTurn: boolean;
  // True when a deferred switch's forced-boundary timeout closed a LIVE turn (the switch genuinely
  // interrupted in-flight work). Consumed by the continuation replay plan, which resolves AFTER the
  // forced close (inFlight already false there). Cleared when the next turn starts.
  forcedSwitchInterruptedLiveTurn: boolean;
};

function rememberClosedTurnId(state: SessionTurnState, turnId: string | null): void {
  if (!turnId) return;
  state.closedTurnIds.delete(turnId);
  state.closedTurnIds.add(turnId);
  while (state.closedTurnIds.size > MAX_CLOSED_TURN_IDS) {
    const oldest = state.closedTurnIds.values().next().value;
    if (oldest === undefined) break;
    state.closedTurnIds.delete(oldest);
  }
}

type ForcedBoundaryRestore = Readonly<{
  state: SessionTurnState;
  version: number;
  previousActiveTurnId: string | null;
  previousActiveTurnRequiresCorrelation: boolean;
  previousClosedTurnIds: readonly string[];
  previousLastEvent: ConnectedServiceTurnLifecycleEvent | null;
  previousForcedSwitchInterruptedLiveTurn: boolean;
}>;

function normalizeTurnId(turnId: string | null | undefined): string | null {
  if (typeof turnId !== 'string') return null;
  const trimmed = turnId.trim();
  return trimmed.length > 0 ? trimmed : null;
}

type TurnIdentityInput = Readonly<{
  sessionId: string;
  turnId?: string;
  runnerActiveTurnId?: string | null;
  runnerCorrelatesFallbackBoundaries?: boolean;
  trackedActiveTurnId?: string;
}>;

export class ConnectedServiceSwitchDeferralConflictError extends Error {
  public readonly code:
    | 'group_generation_conflict'
    | 'switch_cancelled'
    | 'switch_execution_timeout'
    | 'session_terminated'
    | 'daemon_shutdown';

  public constructor(input: Readonly<{
    code: ConnectedServiceSwitchDeferralConflictError['code'];
    message: string;
  }>) {
    super(input.message);
    this.name = 'ConnectedServiceSwitchDeferralConflictError';
    this.code = input.code;
  }
}

function normalizeTarget(target: ConnectedServiceSwitchTarget): ConnectedServiceSwitchTarget {
  return {
    serviceId: String(target.serviceId ?? '').trim(),
    profileId: String(target.profileId ?? '').trim(),
    groupId: String(target.groupId ?? '').trim(),
    generation: Number.isFinite(target.generation) ? Math.max(0, Math.trunc(target.generation)) : 0,
  };
}

export function isSameConnectedServiceSwitchTarget(a: ConnectedServiceSwitchTarget, b: ConnectedServiceSwitchTarget): boolean {
  a = normalizeTarget(a);
  b = normalizeTarget(b);
  return a.serviceId === b.serviceId
    && a.profileId === b.profileId
    && a.groupId === b.groupId
    && a.generation === b.generation;
}

function isOlderGeneration(input: Readonly<{
  pending: ConnectedServiceSwitchTarget;
  next: ConnectedServiceSwitchTarget;
}>): boolean {
  if (input.pending.serviceId !== input.next.serviceId) return false;
  if (input.pending.groupId !== input.next.groupId) return false;
  return input.next.generation < input.pending.generation;
}

function shouldReplacePending(input: Readonly<{
  pendingSource: ConnectedServiceSwitchSource;
  nextSource: ConnectedServiceSwitchSource;
}>): boolean {
  if (input.pendingSource === 'manual' && input.nextSource !== 'manual') {
    return false;
  }
  return true;
}

function createDeferredPromise(): Readonly<{
  promise: Promise<unknown>;
  request: DeferredRequest;
}> {
  let resolve: ((result: unknown) => void) | null = null;
  let reject: ((error: unknown) => void) | null = null;
  const promise = new Promise<unknown>((promiseResolve, promiseReject) => {
    resolve = promiseResolve;
    reject = promiseReject;
  });
  return {
    promise,
    request: {
      resolve: (result) => resolve?.(result),
      reject: (error) => reject?.(error),
    },
  };
}

export type ConnectedServiceSwitchDeferralQueue = Readonly<{
  requestSwitch: (input: ConnectedServiceSwitchRequest) => Promise<unknown>;
  inspectTerminalTurn: (input: TurnIdentityInput) => { accepted: boolean; activeTurnId: string | null };
  recordTurnLifecycleEvent: (input: TurnIdentityInput & { event: ConnectedServiceTurnLifecycleEvent }) => boolean;
  isTurnInFlight: (sessionId: string) => boolean;
  getTurnLifecycleState: (sessionId: string) => Readonly<{
    inFlight: boolean;
    lastEvent: ConnectedServiceTurnLifecycleEvent | null;
    hasProviderActivityThisTurn: boolean;
    forcedSwitchInterruptedLiveTurn: boolean;
  }>;
  cancelSession: (sessionId: string, reason: 'session_terminated' | 'session_restarting') => void;
  cancelAll: (reason: 'daemon_shutdown') => void;
}>;

export function createConnectedServiceSwitchDeferralQueue(
  params: ConnectedServiceSwitchDeferralQueueParams,
): ConnectedServiceSwitchDeferralQueue {
  const timeoutMs = Number.isFinite(params.timeoutMs) ? Math.max(1_000, Math.trunc(params.timeoutMs)) : 60_000;
  const nowMs = params.nowMs ?? Date.now;
  const turnStateBySessionId = new Map<string, SessionTurnState>();
  const pendingBySessionId = new Map<string, PendingSwitch>();

  const emit = (sessionId: string, event: unknown): void => {
    params.emitSessionEvent?.(sessionId, event);
  };

  const readTurnState = (sessionId: string): SessionTurnState => {
    const existing = turnStateBySessionId.get(sessionId);
    if (existing) return existing;
    const created: SessionTurnState = {
      version: 0,
      inFlight: false,
      activeTurnId: null,
      activeTurnRequiresCorrelation: false,
      closedTurnIds: new Set<string>(),
      lastEvent: null,
      hasProviderActivityThisTurn: false,
      forcedSwitchInterruptedLiveTurn: false,
    };
    turnStateBySessionId.set(sessionId, created);
    return created;
  };

  const closeTurnForForcedSwitch = (sessionId: string): ForcedBoundaryRestore | null => {
    const state = turnStateBySessionId.get(sessionId);
    if (state?.inFlight !== true) return null;
    const restore: ForcedBoundaryRestore = {
      state,
      version: state.version,
      previousActiveTurnId: state.activeTurnId,
      previousActiveTurnRequiresCorrelation: state.activeTurnRequiresCorrelation,
      previousClosedTurnIds: [...state.closedTurnIds],
      previousLastEvent: state.lastEvent,
      previousForcedSwitchInterruptedLiveTurn: state.forcedSwitchInterruptedLiveTurn,
    };
    rememberClosedTurnId(state, state.activeTurnId);
    state.inFlight = false;
    state.activeTurnId = null;
    state.activeTurnRequiresCorrelation = false;
    state.lastEvent = 'turn_cancelled';
    // The forced boundary interrupted a LIVE turn: record the fact for the continuation replay
    // plan, which runs after this close and can no longer observe inFlight (idle-session manual
    // switches must NOT send continuation prompts; genuinely interrupted ones must).
    state.forcedSwitchInterruptedLiveTurn = true;
    return restore;
  };

  const restoreForcedBoundaryIfUnchanged = (
    restore: ForcedBoundaryRestore | null | undefined,
    sessionId: string,
  ): void => {
    if (!restore) return;
    if (turnStateBySessionId.get(sessionId) !== restore.state) return;
    if (restore.state.version !== restore.version) return;
    restore.state.inFlight = true;
    restore.state.activeTurnId = restore.previousActiveTurnId;
    restore.state.activeTurnRequiresCorrelation = restore.previousActiveTurnRequiresCorrelation;
    restore.state.closedTurnIds = new Set(restore.previousClosedTurnIds);
    restore.state.lastEvent = restore.previousLastEvent;
    restore.state.forcedSwitchInterruptedLiveTurn = restore.previousForcedSwitchInterruptedLiveTurn;
  };

  const clearPendingTimer = (pending: PendingSwitch): void => {
    if (!pending.timer) return;
    clearTimeout(pending.timer);
    pending.timer = null;
  };

  const settlePending = (pending: PendingSwitch, action: 'resolve' | 'reject', result?: unknown): void => {
    if (pending.settled) return;
    pending.settled = true;
    clearPendingTimer(pending);
    pendingBySessionId.delete(pending.sessionId);
    const requests = [...pending.requests];
    pending.requests.length = 0;
    for (const request of requests) {
      if (action === 'resolve') {
        request.resolve(result);
      } else {
        request.reject(result);
      }
    }
  };

  const executePendingSwitch = async (
    pending: PendingSwitch,
    reason: ConnectedServiceSwitchDeferralCompletionReason,
    forcedBoundaryRestore?: ForcedBoundaryRestore | null,
  ): Promise<void> => {
    if (pending.settled || pending.executing) return;
    // Claim execution synchronously, before the first await, so concurrent terminal events (or a
    // timeout racing a terminal event) cannot both pass the guard and double-invoke runSwitch.
    pending.executing = true;
    clearPendingTimer(pending);
    // CL-1: the deferral-window timer cleared above only bounds the WAIT for a boundary. Bound the
    // runSwitch execution itself too, so a hung switch (stuck materialization, wedged restart signal)
    // rejects the deferred callers instead of stranding them until session teardown. A late runSwitch
    // outcome after the deadline is ignored via the settled guard; the switch machinery downstream is
    // generation-guarded against a stale completion racing a newer request. The completion event
    // reuses the existing wire reason 'aborted_after_timeout' — no new wire enum member.
    const executionDeadline = setTimeout(() => {
      if (pending.settled) return;
      restoreForcedBoundaryIfUnchanged(forcedBoundaryRestore, pending.sessionId);
      emit(pending.sessionId, {
        type: 'connected_service_account_switch_deferral_completed',
        policy: pending.policy,
        reason: 'aborted_after_timeout',
        outcome: 'cancelled',
      });
      settlePending(pending, 'reject', new ConnectedServiceSwitchDeferralConflictError({
        code: 'switch_execution_timeout',
        message: `Connected-service deferred switch execution exceeded ${timeoutMs}ms`,
      }));
    }, timeoutMs);
    try {
      const result = await pending.runSwitch();
      if (pending.settled) return;
      const outcome = pending.resolveCompletionOutcome?.(result) ?? 'proceeded';
      if (outcome !== 'proceeded') {
        restoreForcedBoundaryIfUnchanged(forcedBoundaryRestore, pending.sessionId);
      }
      emit(pending.sessionId, {
        type: 'connected_service_account_switch_deferral_completed',
        policy: pending.policy,
        reason,
        outcome,
      });
      settlePending(pending, 'resolve', result);
    } catch (error) {
      if (pending.settled) return;
      restoreForcedBoundaryIfUnchanged(forcedBoundaryRestore, pending.sessionId);
      settlePending(pending, 'reject', error);
    } finally {
      clearTimeout(executionDeadline);
    }
  };

  const rejectPending = (
    pending: PendingSwitch,
    reason: Extract<ConnectedServiceSwitchDeferralCompletionReason, 'session_terminated' | 'daemon_shutdown'>,
  ): void => {
    if (pending.settled) return;
    emit(pending.sessionId, {
      type: 'connected_service_account_switch_deferral_completed',
      policy: pending.policy,
      reason,
      outcome: 'cancelled',
    });
    const error = new ConnectedServiceSwitchDeferralConflictError({
      code: reason,
      message: `Connected-service deferred switch cancelled: ${reason}`,
    });
    settlePending(pending, 'reject', error);
  };

  const rejectSupersededPending = (pending: PendingSwitch): void => {
    if (pending.settled) return;
    emit(pending.sessionId, {
      type: 'connected_service_account_switch_deferral_completed',
      policy: pending.policy,
      reason: 'switch_cancelled',
      outcome: 'cancelled',
    });
    const error = new ConnectedServiceSwitchDeferralConflictError({
      code: 'switch_cancelled',
      message: 'Connected-service deferred switch was superseded by a newer request',
    });
    settlePending(pending, 'reject', error);
  };

  const resolveRequestDeferralTimeoutMs = (override: number | null | undefined): number | null => {
    if (override === undefined) return timeoutMs;
    if (override === null) return null;
    return Number.isFinite(override) ? Math.max(1_000, Math.trunc(override)) : timeoutMs;
  };

  const schedulePendingTimeout = (pending: PendingSwitch): void => {
    clearPendingTimer(pending);
    if (pending.deferralTimeoutMs === null) return;
    pending.timer = setTimeout(() => {
      // Lane F deferral-timeout escape hatch: the turn boundary never arrived within the timeout, so
      // the deferred switch is forced. Close the turn cleanly at a forced boundary FIRST so the
      // forced switch is a clean terminal transition rather than a silent mid-stream kill: downstream
      // continuation/recovery and the managed-server release in-flight-turn guard then observe a
      // quiesced turn instead of an indefinitely stuck in-flight flag (which would otherwise wedge
      // the forced switch or leak the prior-fingerprint server). If the switch owner ultimately skips
      // or fails before any real lifecycle event arrives, restore the live-turn snapshot.
      const forcedBoundaryRestore = closeTurnForForcedSwitch(pending.sessionId);
      void executePendingSwitch(pending, 'aborted_after_timeout', forcedBoundaryRestore);
    }, pending.deferralTimeoutMs);
  };

  const shouldRunImmediately = (input: ConnectedServiceSwitchRequest): boolean => {
    if (params.disableDeferral) return true;
    const state = readTurnState(input.sessionId);
    if (input.policy === 'defer_until_idle') {
      return state.inFlight !== true;
    }
    return state.inFlight !== true;
  };

  const requestSwitch = async (input: ConnectedServiceSwitchRequest): Promise<unknown> => {
    const sessionId = String(input.sessionId ?? '').trim();
    if (!sessionId) return;
    const target = normalizeTarget(input.target);
    if (shouldRunImmediately(input)) {
      const forcedBoundaryRestore = params.disableDeferral
        ? closeTurnForForcedSwitch(sessionId)
        : null;
      try {
        const result = await input.runSwitch();
        const outcome = input.resolveCompletionOutcome?.(result) ?? 'proceeded';
        if (outcome !== 'proceeded') {
          restoreForcedBoundaryIfUnchanged(forcedBoundaryRestore, sessionId);
        }
        return result;
      } catch (error) {
        restoreForcedBoundaryIfUnchanged(forcedBoundaryRestore, sessionId);
        throw error;
      }
    }

    const requestDeferralTimeoutMs = resolveRequestDeferralTimeoutMs(input.deferralTimeoutMs);
    const deferred = createDeferredPromise();
    const pending = pendingBySessionId.get(sessionId);
    if (!pending) {
      const created: PendingSwitch = {
        sessionId,
        policy: input.policy,
        source: input.source,
        target,
        deferralTimeoutMs: requestDeferralTimeoutMs,
        runSwitch: input.runSwitch,
        resolveCompletionOutcome: input.resolveCompletionOutcome,
        requestedAtMs: nowMs(),
        timer: null,
        requests: [deferred.request],
        settled: false,
        executing: false,
      };
      pendingBySessionId.set(sessionId, created);
      schedulePendingTimeout(created);
      emit(sessionId, {
        type: 'connected_service_account_switch_deferred',
        policy: input.policy,
        awaitingBoundary: input.policy === 'defer_until_turn_boundary',
        timeoutMs: requestDeferralTimeoutMs ?? 0,
      });
      return await deferred.promise;
    }

    const manualOverridesBackground = input.source === 'manual'
      && pending.source === 'automatic'
      && pending.deferralTimeoutMs === null
      && !pending.executing;
    if (isSameConnectedServiceSwitchTarget(pending.target, target) && !manualOverridesBackground) {
      pending.requests.push(deferred.request);
      return await deferred.promise;
    }

    if (isOlderGeneration({ pending: pending.target, next: target })) {
      throw new ConnectedServiceSwitchDeferralConflictError({
        code: 'group_generation_conflict',
        message: 'Connected-service switch generation is older than pending deferred switch',
      });
    }

    if (!shouldReplacePending({ pendingSource: pending.source, nextSource: input.source })) {
      pending.requests.push(deferred.request);
      return await deferred.promise;
    }

    emit(sessionId, {
      type: 'connected_service_account_switch_deferral_superseded',
      policy: input.policy,
      timeoutMs: requestDeferralTimeoutMs ?? 0,
    });
    rejectSupersededPending(pending);

    const replacement: PendingSwitch = {
      sessionId,
      policy: input.policy,
      source: input.source,
      target,
      deferralTimeoutMs: requestDeferralTimeoutMs,
      runSwitch: input.runSwitch,
      resolveCompletionOutcome: input.resolveCompletionOutcome,
      requestedAtMs: nowMs(),
      timer: null,
      requests: [deferred.request],
      settled: false,
      executing: false,
    };
    pendingBySessionId.set(sessionId, replacement);
    schedulePendingTimeout(replacement);
    return await deferred.promise;
  };

  const inspectTerminalTurn = (input: TurnIdentityInput): { accepted: boolean; activeTurnId: string | null } => {
    const incomingTurnId = normalizeTurnId(input.turnId) ?? normalizeTurnId(input.runnerActiveTurnId);
    const state = turnStateBySessionId.get(input.sessionId.trim());
    // A restored marker seeds custody before the queue sees a lifecycle event. Once it has,
    // an old or failed marker write must never fill in a deliberately unknown live identity.
    const activeTurnId = state?.lastEvent == null ? normalizeTurnId(input.trackedActiveTurnId) : state.activeTurnId;
    const requiresCorrelation = state?.lastEvent != null && state.inFlight && state.activeTurnRequiresCorrelation;
    if (incomingTurnId === null) {
      return { accepted: !requiresCorrelation, activeTurnId };
    }
    const accepted = activeTurnId !== null
      ? activeTurnId === incomingTurnId
      : !(state?.closedTurnIds.has(incomingTurnId) ?? false);
    return { accepted, activeTurnId };
  };

  const recordTurnLifecycleEvent = (input: TurnIdentityInput & { event: ConnectedServiceTurnLifecycleEvent }): boolean => {
    const sessionId = input.sessionId.trim();
    if (!sessionId) return false;
    const state = readTurnState(sessionId);
    const normalizedTurnId = normalizeTurnId(input.turnId);
    const hasExplicitRunnerActiveTurnId = input.runnerActiveTurnId !== undefined;
    const normalizedRunnerActiveTurnId = normalizeTurnId(input.runnerActiveTurnId);
    if (input.event === 'prompt_or_steer' || input.event === 'task_started') {
      const previousActiveTurnId = state.lastEvent === null
        ? normalizeTurnId(input.trackedActiveTurnId)
        : state.inFlight ? state.activeTurnId : null;
      const previousRequiresCorrelation = state.lastEvent !== null && state.inFlight
        ? state.activeTurnRequiresCorrelation
        : false;
      state.version += 1;
      const incomingStartTurnId = normalizedTurnId ?? normalizedRunnerActiveTurnId;
      if (incomingStartTurnId !== null) {
        if (previousActiveTurnId && previousActiveTurnId !== incomingStartTurnId) {
          rememberClosedTurnId(state, previousActiveTurnId);
        }
        state.closedTurnIds.delete(incomingStartTurnId);
        state.activeTurnId = incomingStartTurnId;
        state.activeTurnRequiresCorrelation = input.runnerCorrelatesFallbackBoundaries === true
          || (previousActiveTurnId === incomingStartTurnId && previousRequiresCorrelation);
      } else if (hasExplicitRunnerActiveTurnId) {
        // Explicit activeTurnId: null (e.g. Pending prompt admission from idle) proves no prior
        // turn remains active, so any previously tracked turn is superseded instead of inherited.
        rememberClosedTurnId(state, previousActiveTurnId);
        state.activeTurnId = null;
        state.activeTurnRequiresCorrelation = false;
      } else {
        state.activeTurnId = previousActiveTurnId;
        state.activeTurnRequiresCorrelation = previousRequiresCorrelation;
      }
      state.inFlight = true;
      state.lastEvent = input.event;
      // A new turn supersedes any recorded forced-boundary interruption of a previous turn.
      state.forcedSwitchInterruptedLiveTurn = false;
      if (input.event === 'prompt_or_steer') {
        state.hasProviderActivityThisTurn = false;
      }
      if (input.event === 'task_started') {
        state.hasProviderActivityThisTurn = true;
      }
      return true;
    }

    const terminal = inspectTerminalTurn(input);
    if (!terminal.accepted) return false;
    state.version += 1;
    const incomingTerminalTurnId = normalizedTurnId ?? normalizedRunnerActiveTurnId;
    rememberClosedTurnId(state, incomingTerminalTurnId ?? terminal.activeTurnId);
    state.lastEvent = input.event;
    state.inFlight = false;
    state.activeTurnId = null;
    state.activeTurnRequiresCorrelation = false;
    const pending = pendingBySessionId.get(sessionId);
    if (!pending) return true;
    // A cancelled turn still gives the deferred switch its safe boundary. Treat the switch as
    // completed at the boundary so the transcript does not claim it was cancelled right before the
    // real restart/switch attempt is emitted.
    void executePendingSwitch(pending, 'completed_at_boundary');
    return true;
  };

  const isTurnInFlight = (sessionId: string): boolean => {
    const normalizedSessionId = String(sessionId ?? '').trim();
    if (!normalizedSessionId) return false;
    return turnStateBySessionId.get(normalizedSessionId)?.inFlight === true;
  };

  const getTurnLifecycleState = (sessionId: string): Readonly<{
    inFlight: boolean;
    lastEvent: ConnectedServiceTurnLifecycleEvent | null;
    hasProviderActivityThisTurn: boolean;
    forcedSwitchInterruptedLiveTurn: boolean;
  }> => {
    const normalizedSessionId = String(sessionId ?? '').trim();
    if (!normalizedSessionId) {
      return {
        inFlight: false,
        lastEvent: null,
        hasProviderActivityThisTurn: false,
        forcedSwitchInterruptedLiveTurn: false,
      };
    }
    const state = readTurnState(normalizedSessionId);
    return {
      inFlight: state.inFlight,
      lastEvent: state.lastEvent,
      hasProviderActivityThisTurn: state.hasProviderActivityThisTurn,
      forcedSwitchInterruptedLiveTurn: state.forcedSwitchInterruptedLiveTurn,
    };
  };

  const cancelSession = (sessionId: string, reason: 'session_terminated' | 'session_restarting'): void => {
    const normalizedSessionId = String(sessionId ?? '').trim();
    if (!normalizedSessionId) return;
    turnStateBySessionId.delete(normalizedSessionId);
    const pending = pendingBySessionId.get(normalizedSessionId);
    if (!pending) return;
    if (reason === 'session_restarting') {
      // A connected-service forced restart is APPLYING the deferred switch via respawn, not
      // terminating the session. Settle the pending so it never leaks, but emit NO
      // "terminated"/cancelled completion event — the session continues under the restart (otherwise
      // the UI shows a misleading "Account switch cancelled" right as the session restarts; see the
      // exit-143 crash RCA).
      // An executing switch already owns retirement. Let its callback return the selected
      // outcome to every coalesced caller instead of replacing that outcome with void on exit.
      if (pending.executing) return;
      settlePending(pending, 'resolve');
      return;
    }
    rejectPending(pending, reason);
  };

  const cancelAll = (reason: 'daemon_shutdown'): void => {
    const pendingEntries = [...pendingBySessionId.values()];
    turnStateBySessionId.clear();
    for (const pending of pendingEntries) {
      rejectPending(pending, reason);
    }
  };

  return {
    requestSwitch,
    inspectTerminalTurn,
    recordTurnLifecycleEvent,
    isTurnInFlight,
    getTurnLifecycleState,
    cancelSession,
    cancelAll,
  };
}
