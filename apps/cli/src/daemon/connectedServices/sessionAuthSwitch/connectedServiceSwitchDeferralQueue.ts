import type { ConnectedAccountServiceKey } from '@happier-dev/protocol';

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
    runSwitch: (signal?: AbortSignal) => Promise<unknown>;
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
    runSwitch: (signal?: AbortSignal) => Promise<unknown>;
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

type SessionTurnSnapshot = Readonly<{
    inFlight: boolean;
    activeTurnId: string | null;
    lastClosedTurnId: string | null;
    retainedTurnIdAfterMarkerFailure?: string | null;
    lastEvent: ConnectedServiceTurnLifecycleEvent | null;
    hasProviderActivityThisTurn: boolean;
    forcedSwitchInterruptedLiveTurn: boolean;
    awaitingTaskStartedTurnId: string | null;
}>;

type StagedDaemonServiceAdmission = Readonly<{
    token: symbol;
    turnId: string;
    previous: SessionTurnSnapshot;
}>;

export type IdleWitnessSnapshot = Readonly<{
    allowed: boolean;
    epoch: number;
    activeTurnId: string | null;
}>;

type SessionTurnState = {
    inFlight: boolean;
    activeTurnId: string | null;
    lastClosedTurnId: string | null;
    retainedTurnIdAfterMarkerFailure?: string | null;
    lastEvent: ConnectedServiceTurnLifecycleEvent | null;
    hasProviderActivityThisTurn: boolean;
    // True when a deferred switch's forced-boundary timeout closed a LIVE turn (the switch genuinely
    // interrupted in-flight work). Consumed by the continuation replay plan, which resolves AFTER the
    // forced close (inFlight already false there). Cleared when the next turn starts.
    forcedSwitchInterruptedLiveTurn: boolean;
    turnEpoch: number;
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
    }>) => boolean;
    isTurnInFlight: (sessionId: string) => boolean;
    isTrackedTurnClosed: (sessionId: string, trackedTurnId: string) => boolean;
    getTurnLifecycleState: (sessionId: string) => ConnectedServiceSwitchTurnLifecycleState;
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

    const emit = (sessionId: string, event: unknown): void | Promise<void> => (
        params.emitSessionEvent?.(sessionId, event)
    );

    const readTurnState = (sessionId: string): SessionTurnState => {
        const existing = turnStateBySessionId.get(sessionId);
        if (existing) return existing;
        const created: SessionTurnState = {
            inFlight: false,
            activeTurnId: null,
            lastClosedTurnId: null,
            lastEvent: null,
            hasProviderActivityThisTurn: false,
            forcedSwitchInterruptedLiveTurn: false,
            turnEpoch: 0,
            stagedAdmission: null,
            awaitingTaskStartedTurnId: null,
        };
        turnStateBySessionId.set(sessionId, created);
        return created;
    };

    const captureTurnSnapshot = (state: SessionTurnState): SessionTurnSnapshot => ({
        inFlight: state.inFlight,
        activeTurnId: state.activeTurnId,
        lastClosedTurnId: state.lastClosedTurnId,
        ...(state.retainedTurnIdAfterMarkerFailure !== undefined
            ? { retainedTurnIdAfterMarkerFailure: state.retainedTurnIdAfterMarkerFailure }
            : {}),
        lastEvent: state.lastEvent,
        hasProviderActivityThisTurn: state.hasProviderActivityThisTurn,
        forcedSwitchInterruptedLiveTurn: state.forcedSwitchInterruptedLiveTurn,
        awaitingTaskStartedTurnId: state.awaitingTaskStartedTurnId,
    });

    const restoreTurnSnapshot = (state: SessionTurnState, snapshot: SessionTurnSnapshot): void => {
        state.inFlight = snapshot.inFlight;
        state.activeTurnId = snapshot.activeTurnId;
        state.lastClosedTurnId = snapshot.lastClosedTurnId;
        if (snapshot.retainedTurnIdAfterMarkerFailure !== undefined) {
            state.retainedTurnIdAfterMarkerFailure = snapshot.retainedTurnIdAfterMarkerFailure;
        } else {
            delete state.retainedTurnIdAfterMarkerFailure;
        }
        state.lastEvent = snapshot.lastEvent;
        state.hasProviderActivityThisTurn = snapshot.hasProviderActivityThisTurn;
        state.forcedSwitchInterruptedLiveTurn = snapshot.forcedSwitchInterruptedLiveTurn;
        state.awaitingTaskStartedTurnId = snapshot.awaitingTaskStartedTurnId;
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
            pending.executionCancellation.abort();
            void (async () => {
                try {
                    admitPendingEvent(pending, {
                        type: 'connected_service_account_switch_deferral_completed',
                        policy: pending.policy,
                        reason: 'aborted_after_timeout',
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
            pending.selectedResult = await pending.runSwitch(pending.executionCancellation.signal);
            pending.effectApplied = true;
            if (pending.settled) return;
            admitPendingEvent(pending, {
                type: 'connected_service_account_switch_deferral_completed',
                policy: pending.policy,
                reason,
            });
            await pending.admissionTail;
            settlePending(pending, 'resolve');
        } catch (error) {
            if (pending.settled) return;
            settlePending(pending, 'reject', error);
        } finally {
            clearTimeout(executionDeadline);
        }
    };

    const rejectPending = async (
        pending: PendingSwitch,
        reason: Extract<ConnectedServiceSwitchDeferralCompletionReason, 'session_terminated' | 'daemon_shutdown'>,
    ): Promise<void> => {
        if (pending.settled) return;
        pending.executionCancellation.abort();
        admitPendingEvent(pending, {
            type: 'connected_service_account_switch_deferral_completed',
            policy: pending.policy,
            reason,
        });
        await pending.admissionTail;
        const error = new ConnectedServiceSwitchDeferralConflictError({
            code: reason,
            message: `Connected-service deferred switch cancelled: ${reason}`,
        });
        settlePending(pending, 'reject', error);
    };

    const rejectSupersededPending = async (pending: PendingSwitch): Promise<void> => {
        if (pending.settled) return;
        pending.executionCancellation.abort();
        admitPendingEvent(pending, {
            type: 'connected_service_account_switch_deferral_completed',
            policy: pending.policy,
            reason: 'switch_cancelled',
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
            // The boundary never arrived in time. Force the turn to a closed boundary BEFORE running
            // the forced switch so `isTurnInFlight` stops reporting it as live — otherwise the
            // managed-server release guard would keep deferring this now-forced switch (which would
            // leave the prior-fingerprint server pinned). The forced close is observable as
            // turn_cancelled; the switch still emits its `aborted_after_timeout` completion event.
            const state = turnStateBySessionId.get(pending.sessionId);
            if (state?.inFlight === true) {
                state.inFlight = false;
                // Retain exact identity until the runner ends the turn or retires.
                state.lastEvent = 'turn_cancelled';
                // The forced boundary interrupted a LIVE turn: record the fact for the continuation
                // replay plan, which runs after this close and can no longer observe inFlight
                // (idle-session manual switches must NOT send continuation prompts; genuinely
                // interrupted ones must).
                state.forcedSwitchInterruptedLiveTurn = true;
            }
            void executePendingSwitch(pending, 'aborted_after_timeout');
        }, timeoutMs);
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
            return await input.runSwitch();
        }

        const deferred = createDeferredPromise();
        const pending = pendingBySessionId.get(sessionId);
        if (!pending) {
            const created: PendingSwitch = {
                sessionId,
                policy: input.policy,
                source: input.source,
                target,
                runSwitch: input.runSwitch,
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

        if (isSameConnectedServiceSwitchTarget(pending.target, target)) {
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

        const replacement: PendingSwitch = {
            sessionId,
            policy: input.policy,
            source: input.source,
            target,
            runSwitch: input.runSwitch,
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

    const inspectTerminalTurn = (input: TurnLifecycleIdentityInput): TerminalTurnInspection => {
        const sessionId = String(input.sessionId ?? '').trim();
        const turnId = normalizeTurnId(input.turnId);
        const state = sessionId ? turnStateBySessionId.get(sessionId) : undefined;
        // A retained tracked or reattached witness seeds custody before the queue sees a lifecycle
        // event. Once the queue has observed live events, an outdated or unpersisted marker must
        // never fill in or override live turn identity.
        const trackedTurnId = normalizeTurnId(input.trackedActiveTurnId);
        const activeTurnId = state?.lastEvent == null
            ? trackedTurnId
            : state.activeTurnId;
        if (turnId === null || activeTurnId === turnId) {
            return { status: 'boundary', activeTurnId };
        }
        if (activeTurnId !== null) return { status: 'mismatch', activeTurnId };
        if (state?.lastClosedTurnId === turnId) {
            // A failed marker write already released deferral. Only that turn can
            // repair the old marker while the queue remains idle.
            return {
                status: state.retainedTurnIdAfterMarkerFailure === trackedTurnId ? 'marker_retry' : 'mismatch',
                activeTurnId,
            };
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
        const previous = state.stagedAdmission
            ? state.stagedAdmission.previous
            : captureTurnSnapshot(state);
        const token = Symbol('daemon_service_turn_admission');
        state.stagedAdmission = { token, turnId: normalizedTurnId, previous };
        state.turnEpoch += 1;
        state.activeTurnId = normalizedTurnId;
        state.awaitingTaskStartedTurnId = normalizedTurnId;
        delete state.retainedTurnIdAfterMarkerFailure;
        state.inFlight = true;
        state.lastEvent = 'prompt_or_steer';
        state.forcedSwitchInterruptedLiveTurn = false;
        state.hasProviderActivityThisTurn = false;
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
        state.stagedAdmission = null;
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
        const { previous } = state.stagedAdmission;
        restoreTurnSnapshot(state, previous);
        state.stagedAdmission = null;
        state.turnEpoch += 1;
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
            return { allowed: true, epoch: 0, activeTurnId: trackedTurnId };
        }
        const liveActiveTurnId = state.lastEvent === null
            ? trackedTurnId
            : state.activeTurnId;
        const allowed = state.stagedAdmission === null
            && !(state.inFlight && state.awaitingTaskStartedTurnId !== null)
            && !(state.inFlight && state.activeTurnId !== null && state.activeTurnId !== trackedTurnId);
        return {
            allowed,
            epoch: state.turnEpoch,
            activeTurnId: liveActiveTurnId,
        };
    };

    const isIdleWitnessEpochCurrent = (sessionId: string, epoch: number): boolean => {
        const normalizedSessionId = String(sessionId ?? '').trim();
        if (!normalizedSessionId) return false;
        const state = turnStateBySessionId.get(normalizedSessionId);
        if (!state) return epoch === 0;
        return state.turnEpoch === epoch
            && state.stagedAdmission === null
            && !(state.inFlight && state.awaitingTaskStartedTurnId !== null);
    };

    const recordTurnLifecycleEvent = (input: TurnLifecycleIdentityInput & Readonly<{
        event: ConnectedServiceTurnLifecycleEvent;
        activeTurnIdWitness?: string | null;
        expectedEpoch?: number;
        markerWriteFailed?: boolean;
    }>): boolean => {
        const sessionId = String(input.sessionId ?? '').trim();
        if (!sessionId) return false;
        const state = readTurnState(sessionId);
        const normalizedTurnId = normalizeTurnId(input.turnId);
        const trackedActiveTurnId = normalizeTurnId(input.trackedActiveTurnId);
        if (input.event === 'prompt_or_steer' || input.event === 'task_started') {
            if (input.event === 'prompt_or_steer' && input.activeTurnIdWitness === null) {
                if (
                    input.expectedEpoch !== undefined
                    && (
                        state.turnEpoch !== input.expectedEpoch
                        || state.stagedAdmission !== null
                        || (state.inFlight && state.awaitingTaskStartedTurnId !== null)
                    )
                ) {
                    return false;
                }
                state.turnEpoch += 1;
                state.stagedAdmission = null;
                state.awaitingTaskStartedTurnId = null;
                state.lastClosedTurnId = state.activeTurnId ?? trackedActiveTurnId ?? state.lastClosedTurnId;
                delete state.retainedTurnIdAfterMarkerFailure;
                state.activeTurnId = null;
                state.inFlight = false;
                state.lastEvent = input.event;
                state.forcedSwitchInterruptedLiveTurn = false;
                state.hasProviderActivityThisTurn = false;
                return true;
            }
            const witnessedTurnId = normalizeTurnId(input.activeTurnIdWitness);
            const previousActiveTurnId = state.lastEvent === null
                ? trackedActiveTurnId
                : state.inFlight ? state.activeTurnId : null;
            const nextActiveTurnId = normalizedTurnId ?? witnessedTurnId ?? previousActiveTurnId;
            const sameLiveTurn = state.inFlight && nextActiveTurnId !== null && state.activeTurnId === nextActiveTurnId;
            state.turnEpoch += 1;
            state.stagedAdmission = null;
            state.activeTurnId = nextActiveTurnId;
            delete state.retainedTurnIdAfterMarkerFailure;
            state.inFlight = true;
            state.lastEvent = input.event;
            // A new turn supersedes any recorded forced-boundary interruption of a previous turn.
            state.forcedSwitchInterruptedLiveTurn = false;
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
            return true;
        }

        const terminal = inspectTerminalTurn(input);
        if (terminal.status === 'mismatch') return false;
        if (terminal.status === 'marker_retry') {
            if (!input.markerWriteFailed) delete state.retainedTurnIdAfterMarkerFailure;
            return true;
        }
        state.turnEpoch += 1;
        state.stagedAdmission = null;
        state.awaitingTaskStartedTurnId = null;
        state.lastClosedTurnId = normalizedTurnId ?? terminal.activeTurnId ?? state.lastClosedTurnId;
        if (input.markerWriteFailed) {
            state.retainedTurnIdAfterMarkerFailure = trackedActiveTurnId;
        } else {
            delete state.retainedTurnIdAfterMarkerFailure;
        }
        state.lastEvent = input.event;
        state.inFlight = false;
        state.activeTurnId = null;
        const pending = pendingBySessionId.get(sessionId);
        if (!pending) return true;
        void executePendingSwitch(pending, 'completed_at_boundary');
        return true;
    };

    const isTurnInFlight = (sessionId: string): boolean => {
        const normalizedSessionId = String(sessionId ?? '').trim();
        if (!normalizedSessionId) return false;
        return turnStateBySessionId.get(normalizedSessionId)?.inFlight === true;
    };

    const isTrackedTurnClosed = (sessionId: string, trackedTurnId: string): boolean => {
        const normalizedSessionId = String(sessionId ?? '').trim();
        const normalizedTurnId = normalizeTurnId(trackedTurnId);
        if (!normalizedSessionId || !normalizedTurnId) return false;
        const state = turnStateBySessionId.get(normalizedSessionId);
        if (!state || state.inFlight) return false;
        return state.retainedTurnIdAfterMarkerFailure === normalizedTurnId;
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
            inFlight: state.inFlight,
            lastEvent: state.lastEvent,
            hasProviderActivityThisTurn: state.hasProviderActivityThisTurn,
            forcedSwitchInterruptedLiveTurn: state.forcedSwitchInterruptedLiveTurn,
        };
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
                delete state.retainedTurnIdAfterMarkerFailure;
                state.turnEpoch += 1;
                state.stagedAdmission = null;
                state.awaitingTaskStartedTurnId = null;
                state.inFlight = false;
                state.activeTurnId = null;
                state.hasProviderActivityThisTurn = false;
            }
        } else {
            turnStateBySessionId.delete(normalizedSessionId);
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
        isTurnInFlight,
        isTrackedTurnClosed,
        getTurnLifecycleState,
        cancelSession,
        cancelAll,
    };
}
