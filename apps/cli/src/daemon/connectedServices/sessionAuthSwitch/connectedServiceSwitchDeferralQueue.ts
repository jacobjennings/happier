import type {
    ConnectedAccountServiceKey,
    ConnectedServiceAccountSwitchDeferralCompletionOutcome,
} from '@happier-dev/protocol';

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
     * Marks a provisional forced-timeout boundary as committed at actual signal admission so a
     * subsequent turn_cancelled caused by the restart signal cannot downgrade the interruption to
     * a natural turn-boundary completion.
     */
    commitForcedBoundary: () => void;
}>;

export type ConnectedServiceSwitchTarget = Readonly<{
    serviceId: ConnectedAccountServiceKey;
    profileId: string;
    groupId: string;
    generation: number;
}>;

export type ConnectedServiceTurnLifecycleEvent =
    | 'prompt_or_steer'
    | 'task_started'
    | 'assistant_message_end'
    | 'turn_cancelled';

type TurnLifecycleIdentityInput = Readonly<{
    sessionId: string;
    turnId?: string;
    fallbackTurnId?: string | null;
    trackedActiveTurnId?: string | null;
}>;

type TerminalTurnInspection = Readonly<{
    status: 'boundary' | 'marker_retry' | 'mismatch';
    activeTurnId: string | null;
}>;

type ConnectedServiceSwitchRequest = Readonly<{
    sessionId: string;
    policy: ConnectedServiceSwitchDeferralPolicy;
    source: ConnectedServiceSwitchSource;
    target: ConnectedServiceSwitchTarget;
    runSwitch: (
        signal?: AbortSignal,
        context?: ConnectedServiceSwitchExecutionContext,
    ) => Promise<unknown>;
    resolveCompletionOutcome?: (result: unknown) => ConnectedServiceSwitchDeferralCompletionResolution;
}>;

type ConnectedServiceSwitchDeferralQueueParams = Readonly<{
    timeoutMs: number;
    disableDeferral: boolean;
    emitSessionEvent?: (sessionId: string, event: unknown) => void | Promise<void>;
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
    runSwitch: (
        signal?: AbortSignal,
        context?: ConnectedServiceSwitchExecutionContext,
    ) => Promise<unknown>;
    resolveCompletionOutcome?: (result: unknown) => ConnectedServiceSwitchDeferralCompletionResolution;
    executionCancellation: AbortController;
    requestedAtMs: number;
    timer: ReturnType<typeof setTimeout> | null;
    requests: DeferredRequest[];
    settled: boolean;
    // Claimed synchronously when execution begins (before the runSwitch await) so a second terminal
    // turn event arriving during that await cannot re-invoke runSwitch on the same pending.
    executing: boolean;
    // POST-EFFECT SETTLEMENT: set once runSwitch has RESOLVED, i.e. the switch already produced its
    // (possibly irreversible) effect — for a planned runner restart that is the emitted signal. From
    // that moment the request can only be applied or applied-with-incomplete-evidence, never
    // rollback-safe-failed, so `settlePending` refuses to reject it. A still-pending runSwitch
    // (execution timeout, CL-1) is NOT proven applied and keeps rejecting.
    effectApplied: boolean;
    selectedResult: unknown;
    admissionTail: Promise<void>;
};

type ProvisionalForcedBoundary = {
    readonly state: SessionTurnState;
    readonly version: number;
    turnId: string | null;
    readonly previousLastClosedTurnId: string | null;
    previousLastEvent: ConnectedServiceTurnLifecycleEvent | null;
    readonly previousForcedSwitchInterruptedLiveTurn: boolean;
    readonly previousForcedInterruptedTurnOriginId: string | null;
    readonly previousForcedInterruptionOwner: ProvisionalForcedBoundary | null;
    completedAtBoundary: boolean;
    committed: boolean;
};

type StagedDaemonServiceAdmission = Readonly<{
    token: symbol;
    turnId: string;
}>;

export type IdleWitnessSnapshot = Readonly<{
    allowed: boolean;
    epoch: number;
}>;

type SessionTurnState = {
    version: number;
    inFlight: boolean;
    activeTurnId: string | null;
    lastClosedTurnId: string | null;
    retainedTurnIdAfterMarkerFailure?: string | null;
    pendingTerminalMarkerTurnId?: string | null;
    lastEvent: ConnectedServiceTurnLifecycleEvent | null;
    hasProviderActivityThisTurn: boolean;
    // True when a deferred switch's forced-boundary timeout closed a LIVE turn (the switch genuinely
    // interrupted in-flight work). Consumed by the continuation replay plan, which resolves AFTER the
    // forced close (inFlight already false there). Cleared when the next turn starts or when a real
    // terminal turn event closes the turn before signal admission/commit.
    forcedSwitchInterruptedLiveTurn: boolean;
    // Exact live queue turn origin captured for the active/committed forced interruption (null when
    // the interrupted live turn had no turn ID). Preserved across signal-induced turn_cancelled and
    // session_restarting so post-restart continuation uses current queue custody rather than a stale
    // disk marker.
    forcedInterruptedTurnOriginId: string | null;
    // Active provisional forced close awaiting signal admission/settlement. A real terminal turn
    // event arriving while this is set downgrades the forced timeout to a natural boundary.
    provisionalForcedBoundary: ProvisionalForcedBoundary | null;
    // Identifies which forced boundary currently owns `forcedSwitchInterruptedLiveTurn = true`, so a
    // skipped/failed switch never leaves its own interruption marker behind even if `version` moved.
    forcedInterruptionOwner: ProvisionalForcedBoundary | null;
    stagedAdmission: StagedDaemonServiceAdmission | null;
    awaitingTaskStartedTurnId: string | null;
};

export type ConnectedServiceSwitchTurnLifecycleState = Readonly<Pick<
    SessionTurnState,
    'inFlight' | 'lastEvent' | 'hasProviderActivityThisTurn' | 'forcedSwitchInterruptedLiveTurn'
>>;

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

function normalizeTurnId(value: string | null | undefined): string | null {
    const normalized = typeof value === 'string' ? value.trim() : '';
    return normalized || null;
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

function normalizeTarget(target: ConnectedServiceSwitchTarget): ConnectedServiceSwitchTarget {
    return {
        serviceId: String(target.serviceId ?? '').trim(),
        profileId: String(target.profileId ?? '').trim(),
        groupId: String(target.groupId ?? '').trim(),
        generation: Number.isFinite(target.generation) ? Math.max(0, Math.trunc(target.generation)) : 0,
    };
}

export function isSameConnectedServiceSwitchTarget(first: ConnectedServiceSwitchTarget, second: ConnectedServiceSwitchTarget): boolean {
    const a = normalizeTarget(first);
    const b = normalizeTarget(second);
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
    inspectTerminalTurn: (input: TurnLifecycleIdentityInput) => TerminalTurnInspection;
    stageDaemonServiceTurnAdmission: (input: TurnLifecycleIdentityInput & Readonly<{
        turnId: string;
    }>) => symbol | null;
    commitDaemonServiceTurnAdmission: (input: Readonly<{
        sessionId: string;
        token: symbol;
    }>) => boolean;
    abortDaemonServiceTurnAdmission: (input: Readonly<{
        sessionId: string;
        token: symbol;
    }>) => boolean;
    getStagedDaemonServiceAdmissionTurnId: (sessionId: string) => string | null;
    captureIdleWitnessSnapshot: (input: Readonly<{
        sessionId: string;
        trackedActiveTurnId?: string | null;
    }>) => IdleWitnessSnapshot;
    isIdleWitnessEpochCurrent: (sessionId: string, epoch: number) => boolean;
    recordTurnLifecycleEvent: (input: TurnLifecycleIdentityInput & Readonly<{
        event: ConnectedServiceTurnLifecycleEvent;
        activeTurnIdWitness?: string | null;
        expectedEpoch?: number;
        markerWriteFailed?: boolean;
        markerPersistencePending?: boolean;
    }>) => boolean;
    recordTerminalMarkerOutcome: (input: Readonly<{
        sessionId: string;
        turnId: string;
        trackedActiveTurnId?: string | null;
        markerWriteFailed: boolean;
    }>) => void;
    isTurnInFlight: (sessionId: string) => boolean;
    isTrackedTurnClosed: (sessionId: string, trackedTurnId: string) => boolean;
    getActiveTurnId: (sessionId: string) => string | null;
    getForcedInterruptedTurnOriginId: (sessionId: string) => string | null;
    getTurnLifecycleState: (sessionId: string) => ConnectedServiceSwitchTurnLifecycleState;
    getTurnLifecycleSequence: (sessionId: string) => number;
    cancelSession: (sessionId: string, reason: 'session_terminated' | 'session_restarting') => Promise<void>;
    cancelAll: (reason: 'daemon_shutdown') => Promise<void>;
}>;

export function createConnectedServiceSwitchDeferralQueue(
    params: ConnectedServiceSwitchDeferralQueueParams,
): ConnectedServiceSwitchDeferralQueue {
    const timeoutMs = Number.isFinite(params.timeoutMs) ? Math.max(1_000, Math.trunc(params.timeoutMs)) : 60_000;
    const nowMs = params.nowMs ?? Date.now;
    const turnStateBySessionId = new Map<string, SessionTurnState>();
    const pendingBySessionId = new Map<string, PendingSwitch>();
    let nextTurnLifecycleSequence = 0;
    const lastTurnLifecycleSequenceBySessionId = new Map<string, number>();

    const advanceTurnLifecycleSequence = (sessionId: string): number => {
        nextTurnLifecycleSequence += 1;
        lastTurnLifecycleSequenceBySessionId.set(sessionId, nextTurnLifecycleSequence);
        return nextTurnLifecycleSequence;
    };

    const emit = (sessionId: string, event: unknown): void | Promise<void> => (
        params.emitSessionEvent?.(sessionId, event)
    );

    const readTurnState = (sessionId: string): SessionTurnState => {
        const existing = turnStateBySessionId.get(sessionId);
        if (existing) return existing;
        const created: SessionTurnState = {
            version: 0,
            inFlight: false,
            activeTurnId: null,
            lastClosedTurnId: null,
            lastEvent: null,
            hasProviderActivityThisTurn: false,
            forcedSwitchInterruptedLiveTurn: false,
            forcedInterruptedTurnOriginId: null,
            provisionalForcedBoundary: null,
            forcedInterruptionOwner: null,
            stagedAdmission: null,
            awaitingTaskStartedTurnId: null,
        };
        turnStateBySessionId.set(sessionId, created);
        return created;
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
            previousForcedInterruptedTurnOriginId: state.forcedInterruptedTurnOriginId,
            previousForcedInterruptionOwner: state.forcedInterruptionOwner,
            completedAtBoundary: false,
            committed: false,
        };
        // Preserve the last known closed turn ID across a legacy ID-less forced boundary so older
        // terminal notices cannot clear or downgrade a newer ID-less forced boundary.
        state.lastClosedTurnId = state.activeTurnId ?? state.lastClosedTurnId;
        state.inFlight = false;
        // Retain exact identity until the runner ends the turn or retires.
        state.lastEvent = 'turn_cancelled';
        // The forced boundary provisionally interrupted a LIVE turn: record the fact for the
        // continuation replay plan, which runs after this close and can no longer observe inFlight
        // (idle-session manual switches must NOT send continuation prompts; genuinely interrupted
        // ones must). If a real terminal event closes the turn before signal admission/commit, or
        // if the switch skips, fails, or recovers an already-exited runner without delivering a
        // signal, this provisional marker is cleared.
        state.forcedSwitchInterruptedLiveTurn = true;
        state.forcedInterruptedTurnOriginId = state.activeTurnId;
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
            if (turnStateBySessionId.get(sessionId) === boundary.state) {
                boundary.state.forcedSwitchInterruptedLiveTurn = true;
                boundary.state.forcedInterruptedTurnOriginId =
                    boundary.state.version === boundary.version
                        ? (boundary.state.activeTurnId ?? boundary.turnId)
                        : boundary.state.activeTurnId;
                boundary.state.forcedInterruptionOwner = boundary;
            }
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
        if (boundary.state.version === boundary.version) {
            boundary.state.inFlight = false;
        }
        if (boundary.state.forcedInterruptionOwner === boundary) {
            boundary.state.forcedSwitchInterruptedLiveTurn = boundary.previousForcedSwitchInterruptedLiveTurn;
            boundary.state.forcedInterruptedTurnOriginId = boundary.previousForcedInterruptedTurnOriginId;
            boundary.state.forcedInterruptionOwner = boundary.previousForcedInterruptionOwner;
        }
    };

    const createExecutionContext = (
        boundaryRef: { current: ProvisionalForcedBoundary | null },
        sessionId: string,
    ): ConnectedServiceSwitchExecutionContext => ({
        commitForcedBoundary: () => {
            if (!boundaryRef.current) {
                boundaryRef.current = closeTurnForForcedSwitch(sessionId);
            }
            if (boundaryRef.current) {
                commitForcedBoundary(boundaryRef.current, sessionId, { interruptedLiveTurnAtAdmission: true });
            }
        },
    });

    const restoreForcedBoundaryIfUnchanged = (
        boundary: ProvisionalForcedBoundary | null | undefined,
        sessionId: string,
    ): void => {
        if (!boundary) return;
        releaseProvisionalForcedBoundary(boundary, sessionId);
        if (turnStateBySessionId.get(sessionId) !== boundary.state
            || boundary.state.forcedInterruptionOwner !== boundary) return;
        if (boundary.state.version === boundary.version) {
            boundary.state.inFlight = true;
            boundary.state.activeTurnId = boundary.turnId;
            boundary.state.lastClosedTurnId = boundary.previousLastClosedTurnId;
            boundary.state.lastEvent = boundary.previousLastEvent;
            boundary.state.forcedSwitchInterruptedLiveTurn = boundary.previousForcedSwitchInterruptedLiveTurn;
            boundary.state.forcedInterruptedTurnOriginId = boundary.previousForcedInterruptedTurnOriginId;
            boundary.state.forcedInterruptionOwner = boundary.previousForcedInterruptionOwner;
            return;
        }
        // A real lifecycle event advanced version while this forced switch was executing, so keep
        // the real turn state intact (never resurrect inFlight), but clear this switch's own
        // interruption marker because the switch did not proceed.
        boundary.state.forcedSwitchInterruptedLiveTurn = false;
        boundary.state.forcedInterruptedTurnOriginId = null;
        boundary.state.forcedInterruptionOwner = null;
    };

    const clearPendingTimer = (pending: PendingSwitch): void => {
        if (!pending.timer) return;
        clearTimeout(pending.timer);
        pending.timer = null;
    };

    const settlePending = (pending: PendingSwitch, action: 'resolve' | 'reject', error?: unknown): void => {
        if (pending.settled) return;
        pending.settled = true;
        pending.executionCancellation.abort();
        clearPendingTimer(pending);
        if (pendingBySessionId.get(pending.sessionId) === pending) {
            pendingBySessionId.delete(pending.sessionId);
        }
        // Once the switch effect has landed, every later failure (completion-event admission,
        // execution deadline, session teardown, daemon shutdown) is missing EVIDENCE, not an
        // un-happened switch. Rejecting here would tell the caller the switch can be rolled back
        // over an effect it can no longer undo, so the post-effect witness wins at this one seam.
        const settledAction = pending.effectApplied ? 'resolve' : action;
        const requests = [...pending.requests];
        pending.requests.length = 0;
        for (const request of requests) {
            if (settledAction === 'resolve') {
                request.resolve(pending.selectedResult);
            } else {
                request.reject(error);
            }
        }
    };

    const abortPendingExecution = (pending: PendingSwitch): boolean => {
        if (pending.settled) return false;
        if (pending.effectApplied) {
            settlePending(pending, 'resolve');
            return false;
        }
        pending.executionCancellation.abort();
        return true;
    };

    const admitPendingEvent = (pending: PendingSwitch, event: unknown): void => {
        const admission = emit(pending.sessionId, event);
        if (!admission) return;
        pending.admissionTail = pending.admissionTail.then(async () => await admission);
        void pending.admissionTail.catch((error) => {
            settlePending(pending, 'reject', error);
        });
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
        let executionTimedOut = false;
        // CL-1: the deferral-window timer cleared above only bounds the WAIT for a boundary. Bound the
        // runSwitch execution itself too, so a hung switch (stuck materialization, wedged restart signal)
        // rejects the deferred callers instead of stranding them until session teardown. A late runSwitch
        // outcome after the deadline is ignored via the settled guard; the switch machinery downstream is
        // generation-guarded against a stale completion racing a newer request. The completion event
        // reuses the existing wire reason 'aborted_after_timeout' — no new wire enum member.
        const forcedBoundaryRef: { current: ProvisionalForcedBoundary | null } = {
            current: forcedBoundaryRestore ?? null,
        };
        const executionDeadline = setTimeout(() => {
            if (!abortPendingExecution(pending)) return;
            executionTimedOut = true;
            restoreForcedBoundaryIfUnchanged(forcedBoundaryRef.current, pending.sessionId);
            void (async () => {
                try {
                    admitPendingEvent(pending, {
                        type: 'connected_service_account_switch_deferral_completed',
                        policy: pending.policy,
                        reason: 'aborted_after_timeout',
                        outcome: 'cancelled',
                    });
                    await pending.admissionTail;
                    settlePending(pending, 'reject', new ConnectedServiceSwitchDeferralConflictError({
                        code: 'switch_execution_timeout',
                        message: `Connected-service deferred switch execution exceeded ${timeoutMs}ms`,
                    }));
                } catch (error) {
                    settlePending(pending, 'reject', error);
                }
            })();
        }, timeoutMs);
        try {
            const result = await pending.runSwitch(
                pending.executionCancellation.signal,
                createExecutionContext(forcedBoundaryRef, pending.sessionId),
            );
            const resolution = normalizeCompletionResolution(pending.resolveCompletionOutcome?.(result));
            if (pending.settled || (executionTimedOut && resolution.outcome !== 'proceeded')) {
                if (resolution.outcome !== 'proceeded') {
                    restoreForcedBoundaryIfUnchanged(forcedBoundaryRef.current, pending.sessionId);
                } else if (!resolution.interruptedLiveTurn) {
                    settleForcedBoundaryWithoutInterruption(forcedBoundaryRef.current, pending.sessionId);
                }
                return;
            }
            pending.selectedResult = result;
            pending.effectApplied = true;
            if (resolution.outcome !== 'proceeded') {
                restoreForcedBoundaryIfUnchanged(forcedBoundaryRef.current, pending.sessionId);
            } else if (!resolution.interruptedLiveTurn) {
                settleForcedBoundaryWithoutInterruption(forcedBoundaryRef.current, pending.sessionId);
            } else {
                commitForcedBoundary(forcedBoundaryRef.current, pending.sessionId);
            }
            const effectiveReason: ConnectedServiceSwitchDeferralCompletionReason = (
                reason === 'aborted_after_timeout'
                && (
                    forcedBoundaryRef.current?.completedAtBoundary
                    || (resolution.outcome === 'proceeded' && !resolution.interruptedLiveTurn)
                )
                    ? 'completed_at_boundary'
                    : reason
            );
            admitPendingEvent(pending, {
                type: 'connected_service_account_switch_deferral_completed',
                policy: pending.policy,
                reason: effectiveReason,
                outcome: resolution.outcome,
            });
            await pending.admissionTail;
            settlePending(pending, 'resolve');
        } catch (error) {
            if (!pending.effectApplied) {
                restoreForcedBoundaryIfUnchanged(forcedBoundaryRef.current, pending.sessionId);
            }
            settlePending(pending, 'reject', error);
        } finally {
            clearTimeout(executionDeadline);
        }
    };

    const rejectPending = async (
        pending: PendingSwitch,
        reason: Extract<ConnectedServiceSwitchDeferralCompletionReason, 'session_terminated' | 'daemon_shutdown'>,
    ): Promise<void> => {
        if (!abortPendingExecution(pending)) return;
        admitPendingEvent(pending, {
            type: 'connected_service_account_switch_deferral_completed',
            policy: pending.policy,
            reason,
            outcome: 'cancelled',
        });
        await pending.admissionTail;
        const error = new ConnectedServiceSwitchDeferralConflictError({
            code: reason,
            message: `Connected-service deferred switch cancelled: ${reason}`,
        });
        settlePending(pending, 'reject', error);
    };

    const rejectSupersededPending = async (pending: PendingSwitch): Promise<void> => {
        if (!abortPendingExecution(pending)) return;
        admitPendingEvent(pending, {
            type: 'connected_service_account_switch_deferral_completed',
            policy: pending.policy,
            reason: 'switch_cancelled',
            outcome: 'cancelled',
        });
        await pending.admissionTail;
        const error = new ConnectedServiceSwitchDeferralConflictError({
            code: 'switch_cancelled',
            message: 'Connected-service deferred switch was superseded by a newer request',
        });
        settlePending(pending, 'reject', error);
    };

    const schedulePendingTimeout = (pending: PendingSwitch): void => {
        clearPendingTimer(pending);
        pending.timer = setTimeout(() => {
            // The boundary never arrived in time. Provisionally close the turn BEFORE running
            // the forced switch so `isTurnInFlight` stops reporting it as live — otherwise the
            // managed-server release guard would keep deferring this now-forced switch (which would
            // leave the prior-fingerprint server pinned). If a real terminal event closes the turn
            // before signal admission/commit, downgrade to a natural boundary; if the switch owner
            // skips or fails before any real lifecycle event arrives, restore the live-turn snapshot.
            const forcedBoundaryRestore = closeTurnForForcedSwitch(pending.sessionId);
            void executePendingSwitch(pending, 'aborted_after_timeout', forcedBoundaryRestore);
        }, timeoutMs);
    };

    const shouldRunImmediately = (input: ConnectedServiceSwitchRequest): boolean => {
        if (params.disableDeferral) return true;
        const state = readTurnState(input.sessionId);
        return !state.inFlight && state.stagedAdmission === null;
    };

    const requestSwitch = async (input: ConnectedServiceSwitchRequest): Promise<unknown> => {
        const sessionId = String(input.sessionId ?? '').trim();
        if (!sessionId) return;
        const target = normalizeTarget(input.target);
        const pending = pendingBySessionId.get(sessionId);
        if (pending && isSameConnectedServiceSwitchTarget(pending.target, target)) {
            const deferred = createDeferredPromise();
            pending.requests.push(deferred.request);
            return await deferred.promise;
        }
        if (shouldRunImmediately(input)) {
            const forcedBoundaryRef: { current: ProvisionalForcedBoundary | null } = {
                current: params.disableDeferral ? closeTurnForForcedSwitch(sessionId) : null,
            };
            try {
                const result = await input.runSwitch(
                    undefined,
                    createExecutionContext(forcedBoundaryRef, sessionId),
                );
                const resolution = normalizeCompletionResolution(input.resolveCompletionOutcome?.(result));
                if (resolution.outcome !== 'proceeded') {
                    restoreForcedBoundaryIfUnchanged(forcedBoundaryRef.current, sessionId);
                } else if (!resolution.interruptedLiveTurn) {
                    settleForcedBoundaryWithoutInterruption(forcedBoundaryRef.current, sessionId);
                } else {
                    commitForcedBoundary(forcedBoundaryRef.current, sessionId);
                }
                return result;
            } catch (error) {
                restoreForcedBoundaryIfUnchanged(forcedBoundaryRef.current, sessionId);
                throw error;
            }
        }

        const deferred = createDeferredPromise();
        if (!pending) {
            const created: PendingSwitch = {
                sessionId,
                policy: input.policy,
                source: input.source,
                target,
                runSwitch: input.runSwitch,
                resolveCompletionOutcome: input.resolveCompletionOutcome,
                executionCancellation: new AbortController(),
                requestedAtMs: nowMs(),
                timer: null,
                requests: [deferred.request],
                settled: false,
                executing: false,
                effectApplied: false,
                selectedResult: undefined,
                admissionTail: Promise.resolve(),
            };
            pendingBySessionId.set(sessionId, created);
            schedulePendingTimeout(created);
            admitPendingEvent(created, {
                type: 'connected_service_account_switch_deferred',
                policy: input.policy,
                awaitingBoundary: input.policy === 'defer_until_turn_boundary',
                timeoutMs,
            });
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

        const replacement: PendingSwitch = {
            sessionId,
            policy: input.policy,
            source: input.source,
            target,
            runSwitch: input.runSwitch,
            resolveCompletionOutcome: input.resolveCompletionOutcome,
            executionCancellation: new AbortController(),
            requestedAtMs: nowMs(),
            timer: null,
            requests: [deferred.request],
            settled: false,
            executing: false,
            effectApplied: false,
            selectedResult: undefined,
            admissionTail: Promise.resolve(),
        };
        pendingBySessionId.set(sessionId, replacement);
        schedulePendingTimeout(replacement);
        admitPendingEvent(pending, {
            type: 'connected_service_account_switch_deferral_superseded',
            policy: input.policy,
            timeoutMs,
        });
        void rejectSupersededPending(pending).catch((error) => {
            settlePending(pending, 'reject', error);
        });
        return await deferred.promise;
    };

    const inspectTerminalTurn = (
        input: TurnLifecycleIdentityInput,
        inspectCommittedOnly = false,
    ): TerminalTurnInspection => {
        const sessionId = String(input.sessionId ?? '').trim();
        const turnId = normalizeTurnId(input.turnId);
        const fallbackTurnId = normalizeTurnId(input.fallbackTurnId);
        const correlationTurnId = turnId ?? fallbackTurnId;
        const state = sessionId ? turnStateBySessionId.get(sessionId) : undefined;
        // A retained tracked or reattached witness seeds custody before the queue sees a lifecycle
        // event. Once the queue has observed live events, an outdated or unpersisted marker must
        // never fill in or override live turn identity.
        const trackedTurnId = normalizeTurnId(input.trackedActiveTurnId);
        const activeTurnId = state?.lastEvent == null
            ? trackedTurnId
            : state.activeTurnId;
        if (state?.stagedAdmission && !inspectCommittedOnly) {
            return { status: 'mismatch', activeTurnId: state.stagedAdmission.turnId };
        }
        if (correlationTurnId === null) {
            if (activeTurnId !== null) {
                return { status: 'mismatch', activeTurnId };
            }
            return { status: 'boundary', activeTurnId };
        }
        if (activeTurnId === correlationTurnId) {
            return { status: 'boundary', activeTurnId };
        }
        if (activeTurnId !== null) return { status: 'mismatch', activeTurnId };
        if (turnId === null) {
            // Runner-local fallback terminals only correlate against an active live turn;
            // an unmatched or duplicate fallback terminal cannot close idle state or repair markers.
            return { status: 'mismatch', activeTurnId };
        }
        if (state?.lastClosedTurnId === turnId) {
            // A failed marker write or fallback terminal already released deferral. Only an exact
            // terminal for that turn can repair the old marker while the queue remains idle.
            return {
                status: trackedTurnId !== null && state.retainedTurnIdAfterMarkerFailure === trackedTurnId
                    ? 'marker_retry'
                    : 'mismatch',
                activeTurnId,
            };
        }
        const hasOpenLegacyTurn = state === undefined
            || state.lastEvent === null
            || state.inFlight
            || (state.provisionalForcedBoundary !== null && !state.provisionalForcedBoundary.committed);
        if (!hasOpenLegacyTurn) {
            return { status: 'mismatch', activeTurnId };
        }
        return {
            status: state?.retainedTurnIdAfterMarkerFailure === turnId ? 'mismatch' : 'boundary',
            activeTurnId,
        };
    };

    const stageDaemonServiceTurnAdmission = (input: TurnLifecycleIdentityInput & Readonly<{
        turnId: string;
    }>): symbol | null => {
        const sessionId = String(input.sessionId ?? '').trim();
        const normalizedTurnId = normalizeTurnId(input.turnId);
        if (!sessionId || !normalizedTurnId) return null;
        const state = readTurnState(sessionId);
        if (state.stagedAdmission) return null;
        const token = Symbol('daemon_service_turn_admission');
        // Reserve deferral while the marker write is pending. The committed
        // turn and its forced-restart boundary keep their identity until commit.
        state.stagedAdmission = { token, turnId: normalizedTurnId };
        advanceTurnLifecycleSequence(sessionId);
        return token;
    };

    const commitDaemonServiceTurnAdmission = (input: Readonly<{
        sessionId: string;
        token: symbol;
    }>): boolean => {
        const sessionId = String(input.sessionId ?? '').trim();
        if (!sessionId) return false;
        const state = turnStateBySessionId.get(sessionId);
        if (!state || state.stagedAdmission?.token !== input.token) return false;
        const { turnId } = state.stagedAdmission;
        state.stagedAdmission = null;
        if (state.provisionalForcedBoundary && state.provisionalForcedBoundary.turnId !== turnId) {
            state.provisionalForcedBoundary = null;
            state.forcedSwitchInterruptedLiveTurn = false;
            state.forcedInterruptedTurnOriginId = null;
            state.forcedInterruptionOwner = null;
        }
        recordTurnLifecycleEvent({ sessionId, event: 'prompt_or_steer', turnId });
        state.awaitingTaskStartedTurnId = turnId;
        return true;
    };

    const abortDaemonServiceTurnAdmission = (input: Readonly<{
        sessionId: string;
        token: symbol;
    }>): boolean => {
        const sessionId = String(input.sessionId ?? '').trim();
        if (!sessionId) return false;
        const state = turnStateBySessionId.get(sessionId);
        if (!state || state.stagedAdmission?.token !== input.token) return false;
        state.stagedAdmission = null;
        if (!state.inFlight) {
            const pending = pendingBySessionId.get(sessionId);
            if (pending) {
                void executePendingSwitch(pending, 'completed_at_boundary');
            }
        }
        return true;
    };

    const getStagedDaemonServiceAdmissionTurnId = (sessionId: string): string | null => {
        const normalizedSessionId = String(sessionId ?? '').trim();
        if (!normalizedSessionId) return null;
        return turnStateBySessionId.get(normalizedSessionId)?.stagedAdmission?.turnId ?? null;
    };

    const captureIdleWitnessSnapshot = (input: Readonly<{
        sessionId: string;
        trackedActiveTurnId?: string | null;
    }>): IdleWitnessSnapshot => {
        const sessionId = String(input.sessionId ?? '').trim();
        const trackedTurnId = normalizeTurnId(input.trackedActiveTurnId);
        const state = sessionId ? turnStateBySessionId.get(sessionId) : undefined;
        if (!state) {
            return { allowed: true, epoch: 0 };
        }
        const allowed = state.stagedAdmission === null
            && !(state.inFlight && state.awaitingTaskStartedTurnId !== null)
            && !(state.inFlight && state.activeTurnId !== null && state.activeTurnId !== trackedTurnId);
        return {
            allowed,
            epoch: state.version,
        };
    };

    const isIdleWitnessEpochCurrent = (sessionId: string, epoch: number): boolean => {
        const normalizedSessionId = String(sessionId ?? '').trim();
        if (!normalizedSessionId) return false;
        const state = turnStateBySessionId.get(normalizedSessionId);
        if (!state) return epoch === 0;
        return state.version === epoch
            && state.stagedAdmission === null
            && !(state.inFlight && state.awaitingTaskStartedTurnId !== null);
    };

    const recordTurnLifecycleEvent = (input: TurnLifecycleIdentityInput & Readonly<{
        event: ConnectedServiceTurnLifecycleEvent;
        activeTurnIdWitness?: string | null;
        expectedEpoch?: number;
        markerWriteFailed?: boolean;
        markerPersistencePending?: boolean;
    }>): boolean => {
        const sessionId = String(input.sessionId ?? '').trim();
        if (!sessionId) return false;
        const state = readTurnState(sessionId);
        const normalizedTurnId = normalizeTurnId(input.turnId);
        const normalizedFallbackTurnId = normalizeTurnId(input.fallbackTurnId);
        const correlationTurnId = normalizedTurnId ?? normalizedFallbackTurnId;
        const trackedActiveTurnId = normalizeTurnId(input.trackedActiveTurnId);
        if (input.event === 'prompt_or_steer' || input.event === 'task_started') {
            if (state.stagedAdmission) return false;
            if (input.event === 'prompt_or_steer' && input.activeTurnIdWitness === null) {
                if (
                    input.expectedEpoch !== undefined
                    && (
                        state.version !== input.expectedEpoch
                        || (state.inFlight && state.awaitingTaskStartedTurnId !== null)
                    )
                ) {
                    return false;
                }
                state.version += 1;
                state.awaitingTaskStartedTurnId = null;
                state.lastClosedTurnId = state.activeTurnId ?? trackedActiveTurnId ?? state.lastClosedTurnId;
                delete state.retainedTurnIdAfterMarkerFailure;
                delete state.pendingTerminalMarkerTurnId;
                state.activeTurnId = null;
                state.inFlight = false;
                state.lastEvent = input.event;
                state.forcedSwitchInterruptedLiveTurn = false;
                state.forcedInterruptedTurnOriginId = null;
                const provisional = state.provisionalForcedBoundary;
                if (provisional && !provisional.committed) {
                    provisional.completedAtBoundary = true;
                }
                state.provisionalForcedBoundary = null;
                state.forcedInterruptionOwner = null;
                state.hasProviderActivityThisTurn = false;
                advanceTurnLifecycleSequence(sessionId);
                return true;
            }
            const witnessedTurnId = normalizeTurnId(input.activeTurnIdWitness);
            const incomingTurnId = correlationTurnId ?? witnessedTurnId;
            const provisional = state.provisionalForcedBoundary;
            const hasActiveProvisional = provisional !== null && !provisional.committed;
            const previousActiveTurnId = state.lastEvent === null
                ? trackedActiveTurnId
                : (state.inFlight || hasActiveProvisional) ? state.activeTurnId : null;
            const nextActiveTurnId = incomingTurnId ?? previousActiveTurnId;
            const continuesProvisionalTurn = hasActiveProvisional && (
                provisional.turnId !== null
                    ? (incomingTurnId === null || incomingTurnId === provisional.turnId)
                    : (input.event === 'task_started' || incomingTurnId === null || provisional.previousLastEvent === 'prompt_or_steer')
            );
            if (continuesProvisionalTurn) {
                // Same-turn follow-up starts (e.g. provider task_started reusing the prompt_or_steer turn
                // ID, or a follow-up start without a new turn ID) belong to the provisionally timed-out
                // turn. Retain the provisional forced boundary so a matching terminal before signal
                // admission still downgrades to completed_at_boundary without blocking forced admission
                // or losing live-turn restoration if the switch skips.
                provisional.turnId = nextActiveTurnId;
                provisional.previousLastEvent = input.event;
                state.activeTurnId = nextActiveTurnId;
                state.lastClosedTurnId = nextActiveTurnId ?? state.lastClosedTurnId;
                state.forcedInterruptedTurnOriginId = nextActiveTurnId;
                delete state.retainedTurnIdAfterMarkerFailure;
                delete state.pendingTerminalMarkerTurnId;
                if (input.event === 'task_started') {
                    state.awaitingTaskStartedTurnId = null;
                    state.hasProviderActivityThisTurn = true;
                } else if (state.awaitingTaskStartedTurnId !== nextActiveTurnId) {
                    state.awaitingTaskStartedTurnId = null;
                }
                return true;
            }
            const sameLiveTurn = state.inFlight && nextActiveTurnId !== null && state.activeTurnId === nextActiveTurnId;
            const continuesInFlightTurnStart = input.event === 'task_started'
                && state.inFlight
                && state.lastEvent === 'prompt_or_steer'
                && (incomingTurnId === null || previousActiveTurnId === null || incomingTurnId === previousActiveTurnId);
            state.version += 1;
            state.activeTurnId = nextActiveTurnId;
            delete state.retainedTurnIdAfterMarkerFailure;
            delete state.pendingTerminalMarkerTurnId;
            state.inFlight = true;
            state.lastEvent = input.event;
            // A new turn supersedes any recorded forced-boundary interruption of a previous turn.
            state.forcedSwitchInterruptedLiveTurn = false;
            state.forcedInterruptedTurnOriginId = null;
            state.provisionalForcedBoundary = null;
            state.forcedInterruptionOwner = null;
            if (input.event === 'prompt_or_steer') {
                if (state.awaitingTaskStartedTurnId !== nextActiveTurnId) {
                    state.awaitingTaskStartedTurnId = null;
                }
                if (!sameLiveTurn) {
                    state.hasProviderActivityThisTurn = false;
                }
            }
            if (input.event === 'task_started') {
                state.awaitingTaskStartedTurnId = null;
                state.hasProviderActivityThisTurn = true;
            }
            if (!continuesInFlightTurnStart) {
                advanceTurnLifecycleSequence(sessionId);
            }
            return true;
        }

        const terminal = inspectTerminalTurn(input, true);
        if (terminal.status === 'mismatch') return false;
        // An exact terminal admitted before staging can finish persisting while
        // the next admission is provisional. Close the previous turn without
        // releasing the switch while that admission still holds deferral.
        if (state.stagedAdmission && (correlationTurnId === null || terminal.activeTurnId !== correlationTurnId)) {
            return false;
        }
        if (terminal.status === 'marker_retry') {
            if (!input.markerWriteFailed) {
                delete state.retainedTurnIdAfterMarkerFailure;
                delete state.pendingTerminalMarkerTurnId;
            }
            return true;
        }
        state.version += 1;
        state.awaitingTaskStartedTurnId = null;
        state.lastClosedTurnId = correlationTurnId ?? terminal.activeTurnId ?? state.lastClosedTurnId;
        if ((input.markerWriteFailed || (!normalizedTurnId && normalizedFallbackTurnId !== null)) && trackedActiveTurnId) {
            state.retainedTurnIdAfterMarkerFailure = trackedActiveTurnId;
            delete state.pendingTerminalMarkerTurnId;
        } else if (input.markerPersistencePending && trackedActiveTurnId) {
            state.pendingTerminalMarkerTurnId = trackedActiveTurnId;
            delete state.retainedTurnIdAfterMarkerFailure;
        } else {
            delete state.retainedTurnIdAfterMarkerFailure;
            delete state.pendingTerminalMarkerTurnId;
        }
        state.lastEvent = input.event;
        state.inFlight = false;
        state.activeTurnId = null;
        const provisional = state.provisionalForcedBoundary;
        if (provisional && !provisional.committed) {
            // The turn reached its real terminal boundary before signal admission/commit, so this
            // executing forced switch is completing at the actual turn boundary without interrupting work.
            provisional.completedAtBoundary = true;
            state.provisionalForcedBoundary = null;
            if (state.forcedInterruptionOwner === provisional) {
                state.forcedSwitchInterruptedLiveTurn = provisional.previousForcedSwitchInterruptedLiveTurn;
                state.forcedInterruptedTurnOriginId = provisional.previousForcedInterruptedTurnOriginId;
                state.forcedInterruptionOwner = provisional.previousForcedInterruptionOwner;
            }
        }
        if (state.stagedAdmission) return false;
        advanceTurnLifecycleSequence(sessionId);
        const pending = pendingBySessionId.get(sessionId);
        if (!pending) return true;
        void executePendingSwitch(pending, 'completed_at_boundary');
        return true;
    };

    const isTurnInFlight = (sessionId: string): boolean => {
        const normalizedSessionId = String(sessionId ?? '').trim();
        if (!normalizedSessionId) return false;
        const state = turnStateBySessionId.get(normalizedSessionId);
        return state !== undefined && (state.inFlight || state.stagedAdmission !== null);
    };

    const recordTerminalMarkerOutcome = (input: Readonly<{
        sessionId: string;
        turnId: string;
        trackedActiveTurnId?: string | null;
        markerWriteFailed: boolean;
    }>): void => {
        const sessionId = String(input.sessionId ?? '').trim();
        const normalizedTurnId = normalizeTurnId(input.turnId);
        if (!sessionId || !normalizedTurnId) return;
        const state = turnStateBySessionId.get(sessionId);
        if (
            !state
            || state.inFlight
            || state.activeTurnId !== null
            || state.lastClosedTurnId !== normalizedTurnId
        ) {
            return;
        }
        delete state.pendingTerminalMarkerTurnId;
        if (input.markerWriteFailed) {
            const normalizedTrackedTurnId = normalizeTurnId(input.trackedActiveTurnId);
            if (normalizedTrackedTurnId) {
                state.retainedTurnIdAfterMarkerFailure = normalizedTrackedTurnId;
            } else {
                delete state.retainedTurnIdAfterMarkerFailure;
            }
        } else {
            delete state.retainedTurnIdAfterMarkerFailure;
        }
    };

    const isTrackedTurnClosed = (sessionId: string, trackedTurnId: string): boolean => {
        const normalizedSessionId = String(sessionId ?? '').trim();
        const normalizedTurnId = normalizeTurnId(trackedTurnId);
        if (!normalizedSessionId || !normalizedTurnId) return false;
        const state = turnStateBySessionId.get(normalizedSessionId);
        if (!state || state.inFlight || state.stagedAdmission !== null) return false;
        return state.retainedTurnIdAfterMarkerFailure === normalizedTurnId
            || state.pendingTerminalMarkerTurnId === normalizedTurnId;
    };

    const getActiveTurnId = (sessionId: string): string | null => {
        const normalizedSessionId = String(sessionId ?? '').trim();
        if (!normalizedSessionId) return null;
        return turnStateBySessionId.get(normalizedSessionId)?.activeTurnId ?? null;
    };

    const getForcedInterruptedTurnOriginId = (sessionId: string): string | null => {
        const normalizedSessionId = String(sessionId ?? '').trim();
        if (!normalizedSessionId) return null;
        const state = turnStateBySessionId.get(normalizedSessionId);
        if (!state?.forcedSwitchInterruptedLiveTurn) return null;
        return state.forcedInterruptedTurnOriginId;
    };

    const getTurnLifecycleState = (sessionId: string): ConnectedServiceSwitchTurnLifecycleState => {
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
            inFlight: state.inFlight || state.stagedAdmission !== null,
            lastEvent: state.lastEvent,
            hasProviderActivityThisTurn: state.hasProviderActivityThisTurn,
            forcedSwitchInterruptedLiveTurn: state.forcedSwitchInterruptedLiveTurn,
        };
    };

    const getTurnLifecycleSequence = (sessionId: string): number => {
        const normalizedSessionId = String(sessionId ?? '').trim();
        if (!normalizedSessionId) return 0;
        return lastTurnLifecycleSequenceBySessionId.get(normalizedSessionId) ?? 0;
    };

    const cancelSession = async (
        sessionId: string,
        reason: 'session_terminated' | 'session_restarting',
    ): Promise<void> => {
        const normalizedSessionId = String(sessionId ?? '').trim();
        if (!normalizedSessionId) return;
        if (reason === 'session_restarting') {
            // The runner is going away BECAUSE this switch restarted it. The old process's turn is
            // over, but the fact that a forced boundary interrupted a LIVE turn is the evidence the
            // continuation replay plan consumes AFTER the exit — dropping it here silently loses the
            // user's turn. Close the turn, keep the interruption witness until the next turn starts.
            const state = turnStateBySessionId.get(normalizedSessionId);
            if (state) {
                state.version += 1;
                delete state.retainedTurnIdAfterMarkerFailure;
                delete state.pendingTerminalMarkerTurnId;
                state.stagedAdmission = null;
                state.awaitingTaskStartedTurnId = null;
                state.inFlight = false;
                state.activeTurnId = null;
                state.hasProviderActivityThisTurn = false;
            }
        } else {
            turnStateBySessionId.delete(normalizedSessionId);
            lastTurnLifecycleSequenceBySessionId.delete(normalizedSessionId);
        }
        const pending = pendingBySessionId.get(normalizedSessionId);
        if (!pending) return;
        if (reason === 'session_restarting') {
            // Retirement may land inside the selected callback. Let that execution publish its
            // result before resolving joined callers; unexecuted requests remain passive.
            if (pending.executing) return;
            settlePending(pending, 'resolve');
            return;
        }
        await rejectPending(pending, reason);
    };

    const cancelAll = async (reason: 'daemon_shutdown'): Promise<void> => {
        const pendingEntries = [...pendingBySessionId.values()];
        turnStateBySessionId.clear();
        lastTurnLifecycleSequenceBySessionId.clear();
        await Promise.all(pendingEntries.map(async (pending) => await rejectPending(pending, reason)));
    };

    return {
        requestSwitch,
        inspectTerminalTurn,
        stageDaemonServiceTurnAdmission,
        commitDaemonServiceTurnAdmission,
        abortDaemonServiceTurnAdmission,
        getStagedDaemonServiceAdmissionTurnId,
        captureIdleWitnessSnapshot,
        isIdleWitnessEpochCurrent,
        recordTurnLifecycleEvent,
        recordTerminalMarkerOutcome,
        isTurnInFlight,
        isTrackedTurnClosed,
        getActiveTurnId,
        getForcedInterruptedTurnOriginId,
        getTurnLifecycleState,
        getTurnLifecycleSequence,
        cancelSession,
        cancelAll,
    };
}
