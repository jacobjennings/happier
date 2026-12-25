import type { ConnectedServiceAccountSwitchDeferralCompletionOutcome } from '@happier-dev/protocol';

export type ConnectedServiceSwitchDeferralCompletionOutcome = ConnectedServiceAccountSwitchDeferralCompletionOutcome;

export type ConnectedServiceSwitchDeferralCompletionResolution =
  | ConnectedServiceSwitchDeferralCompletionOutcome
  | Readonly<{
      outcome: ConnectedServiceSwitchDeferralCompletionOutcome;
      /**
       * Set to `false` when a deferred switch/restart proceeds via recovery without physically
       * interrupting a live turn (for example, the runner exited before SIGTERM could be delivered).
       * Clears any provisional forced-interruption marker without resurrecting `inFlight`.
       */
      interruptedLiveTurn?: boolean;
    }>;

export type ConnectedServiceSwitchExecutionContext = Readonly<{
  /**
   * Commits an active provisional forced-boundary turn close at signal admission so any terminal
   * turn event emitted as a consequence of that signal cannot rewrite the forced interruption into
   * a natural turn-boundary completion.
   */
  commitForcedBoundary: () => void;
}>;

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
  runSwitch: (context?: ConnectedServiceSwitchExecutionContext) => Promise<unknown>;
  resolveCompletionOutcome?: (result: unknown) => ConnectedServiceSwitchDeferralCompletionResolution;
}>;

type ConnectedServiceSwitchDeferralQueueParams = Readonly<{
  timeoutMs: number;
  pendingAdmissionTimeoutMs?: number;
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
  runSwitch: (context?: ConnectedServiceSwitchExecutionContext) => Promise<unknown>;
  resolveCompletionOutcome?: (result: unknown) => ConnectedServiceSwitchDeferralCompletionResolution;
  requestedAtMs: number;
  timer: ReturnType<typeof setTimeout> | null;
  requests: DeferredRequest[];
  settled: boolean;
  // Claimed synchronously when execution begins (before the runSwitch await) so a second terminal
  // turn event arriving during that await cannot re-invoke runSwitch on the same pending.
  executing: boolean;
};

type SessionTurnState = {
  version: number;
  inFlight: boolean;
  activeTurnId: string | null;
  activeTurnRequiresCorrelation: boolean;
  lastClosedTurnId: string | null;
  lastEvent: ConnectedServiceTurnLifecycleEvent | null;
  hasProviderActivityThisTurn: boolean;
  // True when a deferred switch's forced-boundary timeout closed a LIVE turn (the switch genuinely
  // interrupted in-flight work). Consumed by the continuation replay plan, which resolves AFTER the
  // forced close (inFlight already false there). Cleared when the next turn starts or when a real
  // terminal turn event closes the turn before signal admission/commit.
  forcedSwitchInterruptedLiveTurn: boolean;
  // Active provisional forced close awaiting signal admission/settlement. A real terminal turn
  // event arriving while this is set downgrades the forced timeout to a natural boundary.
  provisionalForcedBoundary: ProvisionalForcedBoundary | null;
  // Identifies which forced boundary currently owns `forcedSwitchInterruptedLiveTurn = true`, so a
  // skipped/failed switch never leaves its own interruption marker behind even if `version` moved.
  forcedInterruptionOwner: ProvisionalForcedBoundary | null;
  // True between Pending prompt admission (`prompt_or_steer` with `requestedAction` and
  // `activeTurnId: null`) and the upcoming turn's real start, explicit Pending cancellation,
  // or bounded Pending admission expiry.
  pendingAdmissionActive: boolean;
  pendingAdmissionTimer: ReturnType<typeof setTimeout> | null;
};

type ProvisionalForcedBoundary = {
  readonly state: SessionTurnState;
  readonly version: number;
  turnId: string | null;
  readonly previousLastClosedTurnId: string | null;
  previousLastEvent: ConnectedServiceTurnLifecycleEvent | null;
  readonly previousForcedSwitchInterruptedLiveTurn: boolean;
  readonly previousForcedInterruptionOwner: ProvisionalForcedBoundary | null;
  readonly previousPendingAdmissionActive: boolean;
  completedAtBoundary: boolean;
  committed: boolean;
};

function normalizeTurnId(turnId: string | null | undefined): string | null {
  if (typeof turnId !== 'string') return null;
  const trimmed = turnId.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function normalizeCompletionResolution(
  value: ConnectedServiceSwitchDeferralCompletionResolution | undefined,
): Readonly<{
  outcome: ConnectedServiceSwitchDeferralCompletionOutcome;
  interruptedLiveTurn: boolean;
}> {
  if (typeof value === 'string') {
    return { outcome: value, interruptedLiveTurn: value === 'proceeded' };
  }
  if (value && typeof value === 'object') {
    return {
      outcome: value.outcome,
      interruptedLiveTurn: value.outcome === 'proceeded' && value.interruptedLiveTurn !== false,
    };
  }
  return { outcome: 'proceeded', interruptedLiveTurn: true };
}

type TurnIdentityInput = Readonly<{
  sessionId: string;
  turnId?: string;
  fallbackTurnId?: string;
  trackedActiveTurnId?: string;
  sampledActiveTurnId?: string;
  isPendingAdmissionSample?: boolean;
  pendingAdmissionStart?: boolean;
  pendingAdmissionCancel?: boolean;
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
  inspectTerminalTurn: (input: TurnIdentityInput) => {
    accepted: boolean;
    activeTurnId: string | null;
    pendingAdmissionActive?: boolean;
  };
  recordTurnLifecycleEvent: (input: TurnIdentityInput & { event: ConnectedServiceTurnLifecycleEvent }) => boolean;
  isTurnInFlight: (sessionId: string) => boolean;
  getActiveTurnId: (sessionId: string) => string | null;
  getTurnLifecycleSequence: (sessionId: string) => number;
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
  const pendingAdmissionTimeoutMs = Number.isFinite(params.pendingAdmissionTimeoutMs)
    ? Math.max(1_000, Math.trunc(params.pendingAdmissionTimeoutMs!))
    : Math.min(timeoutMs, 30_000);
  const nowMs = params.nowMs ?? Date.now;
  const turnStateBySessionId = new Map<string, SessionTurnState>();
  const pendingBySessionId = new Map<string, PendingSwitch>();
  let nextTurnLifecycleSequence = 0;
  const lastTurnLifecycleSequenceBySessionId = new Map<string, number>();

  const advanceTurnLifecycleSequence = (sessionId: string): void => {
    nextTurnLifecycleSequence += 1;
    lastTurnLifecycleSequenceBySessionId.set(sessionId, nextTurnLifecycleSequence);
  };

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
      lastClosedTurnId: null,
      lastEvent: null,
      hasProviderActivityThisTurn: false,
      forcedSwitchInterruptedLiveTurn: false,
      provisionalForcedBoundary: null,
      forcedInterruptionOwner: null,
      pendingAdmissionActive: false,
      pendingAdmissionTimer: null,
    };
    turnStateBySessionId.set(sessionId, created);
    return created;
  };

  const clearPendingAdmissionTimer = (state: SessionTurnState): void => {
    if (!state.pendingAdmissionTimer) return;
    clearTimeout(state.pendingAdmissionTimer);
    state.pendingAdmissionTimer = null;
  };

  const schedulePendingAdmissionTimeout = (sessionId: string, state: SessionTurnState): void => {
    clearPendingAdmissionTimer(state);
    const expectedVersion = state.version;
    state.pendingAdmissionTimer = setTimeout(() => {
      state.pendingAdmissionTimer = null;
      if (turnStateBySessionId.get(sessionId) !== state) return;
      if (state.version !== expectedVersion || !state.pendingAdmissionActive) return;
      state.version += 1;
      advanceTurnLifecycleSequence(sessionId);
      state.pendingAdmissionActive = false;
      state.inFlight = false;
      state.activeTurnId = null;
      state.activeTurnRequiresCorrelation = false;
      state.lastEvent = 'turn_cancelled';
      // No live turn ever started for this Pending admission, so do not claim a forced
      // mid-turn interruption (which would enqueue a spurious continuation prompt).
      state.forcedSwitchInterruptedLiveTurn = false;
      state.provisionalForcedBoundary = null;
      state.forcedInterruptionOwner = null;
      const pending = pendingBySessionId.get(sessionId);
      if (!pending) return;
      void executePendingSwitch(pending, 'completed_at_boundary');
    }, pendingAdmissionTimeoutMs);
  };

  const closeTurnForForcedSwitch = (sessionId: string): ProvisionalForcedBoundary | null => {
    const state = turnStateBySessionId.get(sessionId);
    if (state?.inFlight !== true) return null;
    const boundary: ProvisionalForcedBoundary = {
      state,
      version: state.version,
      turnId: state.activeTurnId,
      previousLastClosedTurnId: state.lastClosedTurnId,
      previousLastEvent: state.lastEvent,
      previousForcedSwitchInterruptedLiveTurn: state.forcedSwitchInterruptedLiveTurn,
      previousForcedInterruptionOwner: state.forcedInterruptionOwner,
      previousPendingAdmissionActive: state.pendingAdmissionActive,
      completedAtBoundary: false,
      committed: false,
    };
    const wasPendingAdmissionOnly = state.pendingAdmissionActive;
    clearPendingAdmissionTimer(state);
    state.pendingAdmissionActive = false;
    // The real terminal can arrive while the switch is deciding whether to
    // proceed. Keep its identity so that it can settle the turn in that window.
    state.lastClosedTurnId = state.activeTurnId ?? state.lastClosedTurnId;
    state.inFlight = false;
    state.lastEvent = 'turn_cancelled';
    if (wasPendingAdmissionOnly) {
      // Unstarted Pending admissions must NOT send continuation prompts.
      state.forcedSwitchInterruptedLiveTurn = false;
      state.provisionalForcedBoundary = null;
      state.forcedInterruptionOwner = null;
      return boundary;
    }
    // The forced boundary provisionally interrupted a LIVE turn: record the fact for the
    // continuation replay plan, which runs after this close and can no longer observe inFlight
    // (idle-session manual switches and unstarted Pending admissions must NOT send continuation
    // prompts; genuinely interrupted live turns must). If a real terminal event closes the turn
    // before signal admission/commit, or if the switch skips, fails, or recovers an already-exited
    // runner without delivering a signal, this provisional marker is cleared.
    state.forcedSwitchInterruptedLiveTurn = true;
    state.provisionalForcedBoundary = boundary;
    state.forcedInterruptionOwner = boundary;
    return boundary;
  };

  const releaseProvisionalForcedBoundary = (
    boundary: ProvisionalForcedBoundary | null | undefined,
    sessionId: string,
  ): void => {
    if (!boundary) return;
    if (turnStateBySessionId.get(sessionId) !== boundary.state) return;
    if (boundary.state.provisionalForcedBoundary === boundary) {
      boundary.state.provisionalForcedBoundary = null;
    }
  };

  const commitForcedBoundary = (
    boundary: ProvisionalForcedBoundary | null | undefined,
    sessionId: string,
    options?: Readonly<{ interruptedLiveTurnAtAdmission?: boolean }>,
  ): void => {
    if (!boundary) return;
    boundary.committed = true;
    if (options?.interruptedLiveTurnAtAdmission) {
      boundary.completedAtBoundary = false;
    }
    releaseProvisionalForcedBoundary(boundary, sessionId);
  };

  const settleForcedBoundaryWithoutInterruption = (
    boundary: ProvisionalForcedBoundary | null | undefined,
    sessionId: string,
  ): void => {
    if (!boundary) return;
    boundary.completedAtBoundary = true;
    releaseProvisionalForcedBoundary(boundary, sessionId);
    if (turnStateBySessionId.get(sessionId) !== boundary.state) return;
    // The runner was already missing before any signal could be delivered. Clear this switch's
    // forced-interruption marker without resurrecting `inFlight` on an already-exited runner.
    if (boundary.state.forcedInterruptionOwner === boundary) {
      boundary.state.forcedSwitchInterruptedLiveTurn = boundary.previousForcedSwitchInterruptedLiveTurn;
      boundary.state.forcedInterruptionOwner = boundary.previousForcedInterruptionOwner;
    }
  };

  const createExecutionContext = (
    boundary: ProvisionalForcedBoundary | null | undefined,
    sessionId: string,
  ): ConnectedServiceSwitchExecutionContext => ({
    commitForcedBoundary: () => {
      commitForcedBoundary(boundary, sessionId, { interruptedLiveTurnAtAdmission: true });
    },
  });

  const restoreForcedBoundaryIfUnchanged = (
    boundary: ProvisionalForcedBoundary | null | undefined,
    sessionId: string,
  ): void => {
    if (!boundary) return;
    releaseProvisionalForcedBoundary(boundary, sessionId);
    if (turnStateBySessionId.get(sessionId) !== boundary.state) return;
    if (boundary.state.version === boundary.version) {
      boundary.state.inFlight = true;
      boundary.state.lastClosedTurnId = boundary.previousLastClosedTurnId;
      boundary.state.lastEvent = boundary.previousLastEvent;
      boundary.state.forcedSwitchInterruptedLiveTurn = boundary.previousForcedSwitchInterruptedLiveTurn;
      boundary.state.forcedInterruptionOwner = boundary.previousForcedInterruptionOwner;
      boundary.state.pendingAdmissionActive = boundary.previousPendingAdmissionActive;
      if (boundary.previousPendingAdmissionActive) {
        schedulePendingAdmissionTimeout(sessionId, boundary.state);
      }
      return;
    }
    // A real lifecycle event advanced version while this forced switch was executing, so keep the
    // real turn state intact (never resurrect inFlight), but clear this switch's own interruption
    // marker because the switch did not proceed.
    if (boundary.state.forcedInterruptionOwner === boundary) {
      boundary.state.forcedSwitchInterruptedLiveTurn = false;
      boundary.state.forcedInterruptionOwner = null;
    }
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
    forcedBoundaryRestore?: ProvisionalForcedBoundary | null,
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
      const result = await pending.runSwitch(createExecutionContext(forcedBoundaryRestore, pending.sessionId));
      if (pending.settled) return;
      const resolution = normalizeCompletionResolution(pending.resolveCompletionOutcome?.(result));
      if (resolution.outcome !== 'proceeded') {
        restoreForcedBoundaryIfUnchanged(forcedBoundaryRestore, pending.sessionId);
      } else if (!resolution.interruptedLiveTurn) {
        settleForcedBoundaryWithoutInterruption(forcedBoundaryRestore, pending.sessionId);
      } else {
        commitForcedBoundary(forcedBoundaryRestore, pending.sessionId);
      }
      const effectiveReason: ConnectedServiceSwitchDeferralCompletionReason = (
        reason === 'aborted_after_timeout' && forcedBoundaryRestore?.completedAtBoundary
          ? 'completed_at_boundary'
          : reason
      );
      emit(pending.sessionId, {
        type: 'connected_service_account_switch_deferral_completed',
        policy: pending.policy,
        reason: effectiveReason,
        outcome: resolution.outcome,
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
      // the forced switch or leak the prior-fingerprint server). If a real terminal event closes the
      // turn before signal admission/commit, downgrade to a natural boundary; if the switch owner
      // skips or fails before any real lifecycle event arrives, restore the live-turn snapshot.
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
        const result = await input.runSwitch(createExecutionContext(forcedBoundaryRestore, sessionId));
        const resolution = normalizeCompletionResolution(input.resolveCompletionOutcome?.(result));
        if (resolution.outcome !== 'proceeded') {
          restoreForcedBoundaryIfUnchanged(forcedBoundaryRestore, sessionId);
        } else if (!resolution.interruptedLiveTurn) {
          settleForcedBoundaryWithoutInterruption(forcedBoundaryRestore, sessionId);
        } else {
          commitForcedBoundary(forcedBoundaryRestore, sessionId);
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

  const inspectTerminalTurn = (input: TurnIdentityInput): {
    accepted: boolean;
    activeTurnId: string | null;
    pendingAdmissionActive: boolean;
  } => {
    const incomingTurnId = normalizeTurnId(input.turnId) ?? normalizeTurnId(input.fallbackTurnId);
    const state = turnStateBySessionId.get(input.sessionId.trim());
    const pendingAdmissionActive = state?.pendingAdmissionActive === true;
    // A restored marker seeds custody before the queue sees a lifecycle event. Once it has,
    // an old or failed marker write must never fill in a deliberately unknown live identity.
    const activeTurnId = state?.lastEvent == null ? normalizeTurnId(input.trackedActiveTurnId) : state.activeTurnId;
    if (input.pendingAdmissionCancel === true) {
      return { accepted: pendingAdmissionActive, activeTurnId, pendingAdmissionActive };
    }
    if (input.isPendingAdmissionSample === true) {
      return { accepted: false, activeTurnId, pendingAdmissionActive };
    }
    if (pendingAdmissionActive) {
      // Pending admitted a prompt from an idle runner and the upcoming turn has not started yet.
      // Delayed terminals from earlier turns (typed, fallback, or ID-less) must not release a
      // waiting restart until the new turn starts, Pending cancels, or the start window expires.
      return { accepted: false, activeTurnId: null, pendingAdmissionActive: true };
    }
    if (incomingTurnId === null) {
      return { accepted: state?.activeTurnRequiresCorrelation !== true, activeTurnId, pendingAdmissionActive: false };
    }
    const accepted = activeTurnId !== null
      ? activeTurnId === incomingTurnId
      : state?.lastClosedTurnId !== incomingTurnId;
    return { accepted, activeTurnId, pendingAdmissionActive: false };
  };

  const recordTurnLifecycleEvent = (input: TurnIdentityInput & { event: ConnectedServiceTurnLifecycleEvent }): boolean => {
    const sessionId = input.sessionId.trim();
    if (!sessionId) return false;
    const state = readTurnState(sessionId);
    const normalizedTurnId = normalizeTurnId(input.turnId);
    const fallbackTurnId = normalizeTurnId(input.fallbackTurnId);
    const incomingTurnId = normalizedTurnId ?? fallbackTurnId;
    if (input.event === 'prompt_or_steer' || input.event === 'task_started') {
      const provisional = state.provisionalForcedBoundary;
      const hasActiveProvisional = provisional !== null && !provisional.committed;
      const previousActiveTurnId = state.lastEvent === null
        ? normalizeTurnId(input.trackedActiveTurnId)
        : (state.inFlight || hasActiveProvisional) ? state.activeTurnId : null;
      const sampledActiveTurnId = normalizeTurnId(input.sampledActiveTurnId);
      if (input.pendingAdmissionStart === true) {
        state.version += 1;
        advanceTurnLifecycleSequence(sessionId);
        state.lastClosedTurnId = previousActiveTurnId ?? state.lastClosedTurnId;
        state.activeTurnId = null;
        state.activeTurnRequiresCorrelation = false;
        state.pendingAdmissionActive = true;
        state.inFlight = true;
        state.lastEvent = input.event;
        state.forcedSwitchInterruptedLiveTurn = false;
        state.provisionalForcedBoundary = null;
        state.forcedInterruptionOwner = null;
        state.hasProviderActivityThisTurn = false;
        schedulePendingAdmissionTimeout(sessionId, state);
        return true;
      }
      if (
        input.isPendingAdmissionSample === true
        && state.pendingAdmissionActive
        && (sampledActiveTurnId === null || sampledActiveTurnId === state.lastClosedTurnId)
      ) {
        // A Pending sample without a newer turn identity does not report a new turn start; keep awaiting the real turn start.
        state.version += 1;
        state.inFlight = true;
        state.lastEvent = input.event;
        state.forcedSwitchInterruptedLiveTurn = false;
        schedulePendingAdmissionTimeout(sessionId, state);
        return true;
      }
      clearPendingAdmissionTimer(state);
      const sampledSupersedesPriorTurn = input.isPendingAdmissionSample === true
        && sampledActiveTurnId !== null
        && sampledActiveTurnId !== previousActiveTurnId;
      const effectiveIncomingTurnId = incomingTurnId ?? sampledActiveTurnId;
      const activeTurnId = effectiveIncomingTurnId ?? previousActiveTurnId;
      const continuesProvisionalTurn = hasActiveProvisional && (
        provisional.turnId !== null
          ? (effectiveIncomingTurnId === null || effectiveIncomingTurnId === provisional.turnId)
          : (input.event === 'task_started' || effectiveIncomingTurnId === null || provisional.previousLastEvent === 'prompt_or_steer')
      );
      const continuesCorrelatedTurn = state.activeTurnRequiresCorrelation && activeTurnId === state.activeTurnId;
      if (continuesProvisionalTurn) {
        // Same-turn follow-up starts (e.g. provider task_started reusing the prompt_or_steer turn
        // ID via beginTurnSync, or pending steer sampling the same turn) belong to the
        // provisionally timed-out turn. Retain the provisional forced boundary so a matching
        // terminal before signal admission still downgrades to completed_at_boundary without
        // blocking forced admission or losing live-turn restoration if the switch skips.
        provisional.turnId = activeTurnId;
        provisional.previousLastEvent = input.event;
        state.activeTurnId = activeTurnId;
        state.lastClosedTurnId = activeTurnId ?? state.lastClosedTurnId;
        state.activeTurnRequiresCorrelation = fallbackTurnId !== null || continuesCorrelatedTurn;
        if (input.event === 'task_started') {
          state.hasProviderActivityThisTurn = true;
        }
        return true;
      }
      const continuesInFlightTurnStart = input.event === 'task_started'
        && state.inFlight
        && state.lastEvent === 'prompt_or_steer'
        && (effectiveIncomingTurnId === null || previousActiveTurnId === null || effectiveIncomingTurnId === previousActiveTurnId);
      state.version += 1;
      if (!continuesInFlightTurnStart) {
        advanceTurnLifecycleSequence(sessionId);
      }
      if (sampledSupersedesPriorTurn && previousActiveTurnId !== null) {
        state.lastClosedTurnId = previousActiveTurnId;
      }
      state.pendingAdmissionActive = false;
      state.activeTurnId = activeTurnId;
      state.activeTurnRequiresCorrelation = fallbackTurnId !== null || sampledSupersedesPriorTurn || continuesCorrelatedTurn;
      state.inFlight = true;
      state.lastEvent = input.event;
      // A new turn supersedes any recorded forced-boundary interruption of a previous turn.
      state.forcedSwitchInterruptedLiveTurn = false;
      state.provisionalForcedBoundary = null;
      state.forcedInterruptionOwner = null;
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
    clearPendingAdmissionTimer(state);
    state.version += 1;
    advanceTurnLifecycleSequence(sessionId);
    state.pendingAdmissionActive = false;
    state.lastClosedTurnId = incomingTurnId ?? terminal.activeTurnId ?? state.lastClosedTurnId;
    state.lastEvent = input.event;
    state.inFlight = false;
    state.activeTurnId = null;
    state.activeTurnRequiresCorrelation = false;
    const provisional = state.provisionalForcedBoundary;
    if (provisional && !provisional.committed) {
      // The turn reached its real terminal boundary before signal admission/commit, so this
      // executing forced switch is completing at the actual turn boundary without interrupting work.
      provisional.completedAtBoundary = true;
      state.provisionalForcedBoundary = null;
      if (state.forcedInterruptionOwner === provisional) {
        state.forcedSwitchInterruptedLiveTurn = provisional.previousForcedSwitchInterruptedLiveTurn;
        state.forcedInterruptionOwner = provisional.previousForcedInterruptionOwner;
      }
    }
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

  const getActiveTurnId = (sessionId: string): string | null => {
    const normalizedSessionId = String(sessionId ?? '').trim();
    if (!normalizedSessionId) return null;
    return turnStateBySessionId.get(normalizedSessionId)?.activeTurnId ?? null;
  };

  const getTurnLifecycleSequence = (sessionId: string): number => {
    const normalizedSessionId = String(sessionId ?? '').trim();
    if (!normalizedSessionId) return 0;
    return lastTurnLifecycleSequenceBySessionId.get(normalizedSessionId) ?? 0;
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
    const existingState = turnStateBySessionId.get(normalizedSessionId);
    if (existingState) {
      clearPendingAdmissionTimer(existingState);
    }
    turnStateBySessionId.delete(normalizedSessionId);
    if (reason === 'session_terminated') {
      lastTurnLifecycleSequenceBySessionId.delete(normalizedSessionId);
    }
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
    for (const state of turnStateBySessionId.values()) {
      clearPendingAdmissionTimer(state);
    }
    turnStateBySessionId.clear();
    lastTurnLifecycleSequenceBySessionId.clear();
    for (const pending of pendingEntries) {
      rejectPending(pending, reason);
    }
  };

  return {
    requestSwitch,
    inspectTerminalTurn,
    recordTurnLifecycleEvent,
    isTurnInFlight,
    getActiveTurnId,
    getTurnLifecycleSequence,
    getTurnLifecycleState,
    cancelSession,
    cancelAll,
  };
}
