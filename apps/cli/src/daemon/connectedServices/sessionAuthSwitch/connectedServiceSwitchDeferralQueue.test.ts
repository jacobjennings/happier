import { beforeEach, describe, expect, it, vi } from 'vitest';

import {
    ConnectedServiceSwitchDeferralConflictError,
    createConnectedServiceSwitchDeferralQueue,
    type ConnectedServiceSwitchTarget,
} from './connectedServiceSwitchDeferralQueue';

function target(overrides: Partial<ConnectedServiceSwitchTarget> = {}): ConnectedServiceSwitchTarget {
    return {
        serviceId: 'openai-codex',
        profileId: 'primary',
        groupId: 'main',
        generation: 5,
        ...overrides,
    };
}

describe('connectedServiceSwitchDeferralQueue', () => {
    beforeEach(() => {
        vi.useFakeTimers();
    });

    it('defers restart_resume until assistant-message-end when the session is mid-turn', async () => {
        const emitSessionEvent = vi.fn();
        const runSwitch = vi.fn(async () => {});
        const queue = createConnectedServiceSwitchDeferralQueue({
            timeoutMs: 60_000,
            disableDeferral: false,
            emitSessionEvent,
        });

        queue.recordTurnLifecycleEvent({ sessionId: 'sess_1', event: 'prompt_or_steer' });

        const pending = queue.requestSwitch({
            sessionId: 'sess_1',
            policy: 'defer_until_turn_boundary',
            source: 'manual',
            target: target(),
            runSwitch,
        });

        expect(runSwitch).not.toHaveBeenCalled();
        expect(emitSessionEvent).toHaveBeenCalledWith('sess_1', expect.objectContaining({
            type: 'connected_service_account_switch_deferred',
            policy: 'defer_until_turn_boundary',
            awaitingBoundary: true,
            timeoutMs: 60_000,
        }));

        queue.recordTurnLifecycleEvent({ sessionId: 'sess_1', event: 'assistant_message_end' });
        await pending;

        expect(runSwitch).toHaveBeenCalledTimes(1);
        expect(emitSessionEvent).toHaveBeenCalledWith('sess_1', expect.objectContaining({
            type: 'connected_service_account_switch_deferral_completed',
            reason: 'completed_at_boundary',
        }));
    });

    it('defers automatic restarts while resumed provider work has an active task marker', async () => {
        const runSwitch = vi.fn(async () => {});
        const queue = createConnectedServiceSwitchDeferralQueue({
            timeoutMs: 60_000,
            disableDeferral: false,
        });

        queue.recordTurnLifecycleEvent({ sessionId: 'sess_1', event: 'task_started' });

        const pending = queue.requestSwitch({
            sessionId: 'sess_1',
            policy: 'defer_until_turn_boundary',
            source: 'automatic',
            target: target(),
            runSwitch,
        });

        expect(runSwitch).not.toHaveBeenCalled();

        queue.recordTurnLifecycleEvent({ sessionId: 'sess_1', event: 'assistant_message_end' });
        await pending;

        expect(runSwitch).toHaveBeenCalledTimes(1);
    });

    it('exposes current turn in-flight state for continuation eligibility', () => {
        const queue = createConnectedServiceSwitchDeferralQueue({
            timeoutMs: 60_000,
            disableDeferral: false,
        });

        expect(queue.isTurnInFlight('sess_1')).toBe(false);

        queue.recordTurnLifecycleEvent({ sessionId: 'sess_1', event: 'prompt_or_steer' });
        expect(queue.isTurnInFlight('sess_1')).toBe(true);

        queue.recordTurnLifecycleEvent({ sessionId: 'sess_1', event: 'assistant_message_end' });
        expect(queue.isTurnInFlight('sess_1')).toBe(false);
    });

    it('records an exact null prompt witness as idle without changing ordinary prompt semantics', () => {
        const queue = createConnectedServiceSwitchDeferralQueue({
            timeoutMs: 60_000,
            disableDeferral: false,
        });

        queue.recordTurnLifecycleEvent({ sessionId: 'sess_1', event: 'task_started' });
        expect(queue.isTurnInFlight('sess_1')).toBe(true);

        queue.recordTurnLifecycleEvent({
            sessionId: 'sess_1',
            event: 'prompt_or_steer',
            activeTurnIdWitness: 'turn_1',
        });
        expect(queue.isTurnInFlight('sess_1')).toBe(true);

        queue.recordTurnLifecycleEvent({
            sessionId: 'sess_1',
            event: 'prompt_or_steer',
            activeTurnIdWitness: null,
        });
        expect(queue.isTurnInFlight('sess_1')).toBe(false);
    });

    it('exposes lifecycle evidence so recovery can distinguish first-prompt retry from mid-turn continuation', () => {
        const queue = createConnectedServiceSwitchDeferralQueue({
            timeoutMs: 60_000,
            disableDeferral: false,
        });

        expect(queue.getTurnLifecycleState('sess_1')).toEqual({
            inFlight: false,
            lastEvent: null,
            hasProviderActivityThisTurn: false,
            forcedSwitchInterruptedLiveTurn: false,
        });

        queue.recordTurnLifecycleEvent({ sessionId: 'sess_1', event: 'prompt_or_steer' });
        expect(queue.getTurnLifecycleState('sess_1')).toEqual({
            inFlight: true,
            lastEvent: 'prompt_or_steer',
            hasProviderActivityThisTurn: false,
            forcedSwitchInterruptedLiveTurn: false,
        });

        queue.recordTurnLifecycleEvent({ sessionId: 'sess_1', event: 'task_started' });
        expect(queue.getTurnLifecycleState('sess_1')).toEqual({
            inFlight: true,
            lastEvent: 'task_started',
            hasProviderActivityThisTurn: true,
            forcedSwitchInterruptedLiveTurn: false,
        });

        queue.recordTurnLifecycleEvent({ sessionId: 'sess_1', event: 'assistant_message_end' });
        expect(queue.getTurnLifecycleState('sess_1')).toEqual({
            inFlight: false,
            lastEvent: 'assistant_message_end',
            hasProviderActivityThisTurn: true,
            forcedSwitchInterruptedLiveTurn: false,
        });
    });

    it('falls back to abort-and-restart exactly once when boundary timeout expires', async () => {
        const runSwitch = vi.fn(async () => {});
        const queue = createConnectedServiceSwitchDeferralQueue({
            timeoutMs: 60_000,
            disableDeferral: false,
        });

        queue.recordTurnLifecycleEvent({ sessionId: 'sess_1', event: 'prompt_or_steer' });
        const pending = queue.requestSwitch({
            sessionId: 'sess_1',
            policy: 'defer_until_turn_boundary',
            source: 'manual',
            target: target(),
            runSwitch,
        });

        vi.advanceTimersByTime(59_999);
        expect(runSwitch).not.toHaveBeenCalled();

        vi.advanceTimersByTime(1);
        await pending;

        expect(runSwitch).toHaveBeenCalledTimes(1);

        queue.recordTurnLifecycleEvent({ sessionId: 'sess_1', event: 'assistant_message_end' });
        expect(runSwitch).toHaveBeenCalledTimes(1);
    });

    it('runs a deferred switch only once when two terminal events arrive while runSwitch is in flight', async () => {
        let releaseRunSwitch: () => void = () => {};
        const runSwitch = vi.fn(() => new Promise<void>((resolve) => {
            releaseRunSwitch = resolve;
        }));
        const emitSessionEvent = vi.fn();
        const queue = createConnectedServiceSwitchDeferralQueue({
            timeoutMs: 60_000,
            disableDeferral: false,
            emitSessionEvent,
        });

        queue.recordTurnLifecycleEvent({ sessionId: 'sess_1', event: 'prompt_or_steer' });
        const pending = queue.requestSwitch({
            sessionId: 'sess_1',
            policy: 'defer_until_turn_boundary',
            source: 'manual',
            target: target(),
            runSwitch,
        });

        // Two terminal turn events land back-to-back within the window where runSwitch is awaited but
        // has not yet settled the pending. The executing flag must be claimed synchronously at entry so
        // the second event is a no-op — otherwise runSwitch (a SIGTERM/restart signal) fires twice and
        // the completion event is double-emitted.
        queue.recordTurnLifecycleEvent({ sessionId: 'sess_1', event: 'assistant_message_end' });
        queue.recordTurnLifecycleEvent({ sessionId: 'sess_1', event: 'turn_cancelled' });

        expect(runSwitch).toHaveBeenCalledTimes(1);

        releaseRunSwitch();
        await pending;

        expect(runSwitch).toHaveBeenCalledTimes(1);
        const completedEvents = emitSessionEvent.mock.calls.filter(
            ([, event]) => (event as { type?: string }).type === 'connected_service_account_switch_deferral_completed',
        );
        expect(completedEvents).toHaveLength(1);
    });

    it('rejects the deferred callers with a bounded typed error when runSwitch itself hangs (CL-1)', async () => {
        // A hung runSwitch (stuck materialization / network hang) must not strand the deferred callers
        // forever: the deferral-window timer is cleared at execute-start, so without an execution bound
        // the pending leaks until session teardown.
        let executionSignal: AbortSignal | undefined;
        const runSwitch = vi.fn((signal?: AbortSignal) => {
            executionSignal = signal;
            return new Promise<void>(() => {});
        });
        const emitSessionEvent = vi.fn();
        const queue = createConnectedServiceSwitchDeferralQueue({
            timeoutMs: 60_000,
            disableDeferral: false,
            emitSessionEvent,
        });

        queue.recordTurnLifecycleEvent({ sessionId: 'sess_1', event: 'prompt_or_steer' });
        const pending = queue.requestSwitch({
            sessionId: 'sess_1',
            policy: 'defer_until_turn_boundary',
            source: 'manual',
            target: target(),
            runSwitch,
        });
        const outcome = expect(pending).rejects.toMatchObject({
            name: 'ConnectedServiceSwitchDeferralConflictError',
            code: 'switch_execution_timeout',
        });

        queue.recordTurnLifecycleEvent({ sessionId: 'sess_1', event: 'assistant_message_end' });
        expect(runSwitch).toHaveBeenCalledTimes(1);
        expect(executionSignal?.aborted).toBe(false);

        vi.advanceTimersByTime(60_000);
        await outcome;
        expect(executionSignal?.aborted).toBe(true);
        expect(emitSessionEvent).toHaveBeenCalledWith('sess_1', expect.objectContaining({
            type: 'connected_service_account_switch_deferral_completed',
            reason: 'aborted_after_timeout',
        }));

        // The pending entry is settled and cleared: a fresh idle-session request runs immediately
        // instead of piggybacking onto the leaked hung pending.
        const followUp = vi.fn(async () => {});
        await queue.requestSwitch({
            sessionId: 'sess_1',
            policy: 'defer_until_turn_boundary',
            source: 'manual',
            target: target(),
            runSwitch: followUp,
        });
        expect(followUp).toHaveBeenCalledTimes(1);
    });

    it('force-closes the in-flight turn at a boundary when the timeout forces the switch', async () => {
        const runSwitch = vi.fn(async () => {});
        const queue = createConnectedServiceSwitchDeferralQueue({
            timeoutMs: 60_000,
            disableDeferral: false,
        });

        queue.recordTurnLifecycleEvent({ sessionId: 'sess_1', event: 'prompt_or_steer' });
        expect(queue.isTurnInFlight('sess_1')).toBe(true);
        const pending = queue.requestSwitch({
            sessionId: 'sess_1',
            policy: 'defer_until_turn_boundary',
            source: 'manual',
            target: target(),
            runSwitch,
        });

        vi.advanceTimersByTime(60_000);
        await pending;

        expect(runSwitch).toHaveBeenCalledTimes(1);
        // After a forced (timeout) switch, the turn must no longer report in-flight, so the
        // managed-server release guard does not defer the now-forced switch (which would otherwise
        // leak the prior-fingerprint server). The forced boundary is observable as turn_cancelled.
        expect(queue.isTurnInFlight('sess_1')).toBe(false);
        expect(queue.getTurnLifecycleState('sess_1').lastEvent).toBe('turn_cancelled');
        // The forced boundary genuinely interrupted a live turn — the continuation replay plan needs
        // this fact, because at plan-resolution time the turn is already closed (inFlight false).
        expect(queue.getTurnLifecycleState('sess_1').forcedSwitchInterruptedLiveTurn).toBe(true);

        // The interruption fact is scoped to the interrupted turn: the next prompt starts a new turn
        // and clears it, so a later idle-session switch cannot read it as stale interruption evidence.
        queue.recordTurnLifecycleEvent({ sessionId: 'sess_1', event: 'prompt_or_steer' });
        expect(queue.getTurnLifecycleState('sess_1').forcedSwitchInterruptedLiveTurn).toBe(false);
    });

    it('does not record a forced-boundary interruption when the switch runs at a clean boundary', async () => {
        const runSwitch = vi.fn(async () => {});
        const queue = createConnectedServiceSwitchDeferralQueue({
            timeoutMs: 60_000,
            disableDeferral: false,
        });

        // Mid-turn request defers; the turn then completes normally BEFORE the timeout would fire, so
        // the switch runs at a clean boundary — no live turn was interrupted.
        queue.recordTurnLifecycleEvent({ sessionId: 'sess_1', event: 'prompt_or_steer' });
        const pending = queue.requestSwitch({
            sessionId: 'sess_1',
            policy: 'defer_until_turn_boundary',
            source: 'manual',
            target: target(),
            runSwitch,
        });
        queue.recordTurnLifecycleEvent({ sessionId: 'sess_1', event: 'assistant_message_end' });
        await pending;

        expect(runSwitch).toHaveBeenCalledTimes(1);
        expect(queue.getTurnLifecycleState('sess_1').forcedSwitchInterruptedLiveTurn).toBe(false);
    });

    it('bypasses deferral when HAPPIER_CONNECTED_SERVICES_DISABLE_TURN_DEFERRAL is enabled', async () => {
        const runSwitch = vi.fn(async () => {});
        const queue = createConnectedServiceSwitchDeferralQueue({
            timeoutMs: 60_000,
            disableDeferral: true,
        });

        queue.recordTurnLifecycleEvent({ sessionId: 'sess_1', event: 'prompt_or_steer' });
        await queue.requestSwitch({
            sessionId: 'sess_1',
            policy: 'defer_until_turn_boundary',
            source: 'manual',
            target: target(),
            runSwitch,
        });

        expect(runSwitch).toHaveBeenCalledTimes(1);
    });

    it('treats turn cancellation as a real boundary completion instead of a cancelled switch', async () => {
        const emitSessionEvent = vi.fn();
        const runSwitch = vi.fn(async () => {});
        const queue = createConnectedServiceSwitchDeferralQueue({
            timeoutMs: 60_000,
            disableDeferral: false,
            emitSessionEvent,
        });

        queue.recordTurnLifecycleEvent({ sessionId: 'sess_1', event: 'prompt_or_steer' });
        const pending = queue.requestSwitch({
            sessionId: 'sess_1',
            policy: 'defer_until_turn_boundary',
            source: 'manual',
            target: target(),
            runSwitch,
        });

        queue.recordTurnLifecycleEvent({ sessionId: 'sess_1', event: 'turn_cancelled' });
        await pending;

        expect(runSwitch).toHaveBeenCalledTimes(1);
        expect(emitSessionEvent).toHaveBeenCalledWith('sess_1', expect.objectContaining({
            type: 'connected_service_account_switch_deferral_completed',
            reason: 'completed_at_boundary',
        }));
    });

    it('exposes the canonical turn lifecycle state for policy callers', () => {
        const queue = createConnectedServiceSwitchDeferralQueue({
            timeoutMs: 60_000,
            disableDeferral: false,
        });

        expect(queue.getTurnLifecycleState('sess_1')).toEqual({
            inFlight: false,
            lastEvent: null,
            hasProviderActivityThisTurn: false,
            forcedSwitchInterruptedLiveTurn: false,
        });

        queue.recordTurnLifecycleEvent({ sessionId: 'sess_1', event: 'prompt_or_steer' });
        expect(queue.getTurnLifecycleState('sess_1')).toEqual({
            inFlight: true,
            lastEvent: 'prompt_or_steer',
            hasProviderActivityThisTurn: false,
            forcedSwitchInterruptedLiveTurn: false,
        });

        queue.recordTurnLifecycleEvent({ sessionId: 'sess_1', event: 'assistant_message_end' });
        expect(queue.getTurnLifecycleState('sess_1')).toEqual({
            inFlight: false,
            lastEvent: 'assistant_message_end',
            hasProviderActivityThisTurn: false,
            forcedSwitchInterruptedLiveTurn: false,
        });
    });

    it('coalesces same-target requests, cancels superseded requests, and rejects older generations', async () => {
        const emitSessionEvent = vi.fn();
        const runSwitch = vi.fn(async () => {});
        const queue = createConnectedServiceSwitchDeferralQueue({
            timeoutMs: 60_000,
            disableDeferral: false,
            emitSessionEvent,
        });

        queue.recordTurnLifecycleEvent({ sessionId: 'sess_1', event: 'prompt_or_steer' });

        const first = queue.requestSwitch({
            sessionId: 'sess_1',
            policy: 'defer_until_turn_boundary',
            source: 'automatic',
            target: target({ generation: 5 }),
            runSwitch,
        });
        const coalesced = queue.requestSwitch({
            sessionId: 'sess_1',
            policy: 'defer_until_turn_boundary',
            source: 'automatic',
            target: target({ generation: 5 }),
            runSwitch,
        });
        const replacedByNewerGeneration = queue.requestSwitch({
            sessionId: 'sess_1',
            policy: 'defer_until_turn_boundary',
            source: 'automatic',
            target: target({ profileId: 'backup', generation: 6 }),
            runSwitch,
        });

        await expect(queue.requestSwitch({
            sessionId: 'sess_1',
            policy: 'defer_until_turn_boundary',
            source: 'automatic',
            target: target({ profileId: 'older', generation: 4 }),
            runSwitch,
        })).rejects.toMatchObject({ code: 'group_generation_conflict' });

        const replacedByManual = queue.requestSwitch({
            sessionId: 'sess_1',
            policy: 'defer_until_turn_boundary',
            source: 'manual',
            target: target({ profileId: 'manual', generation: 6 }),
            runSwitch,
        });

        queue.recordTurnLifecycleEvent({ sessionId: 'sess_1', event: 'assistant_message_end' });
        await expect(first).rejects.toMatchObject({ code: 'switch_cancelled' });
        await expect(coalesced).rejects.toMatchObject({ code: 'switch_cancelled' });
        await expect(replacedByNewerGeneration).rejects.toMatchObject({ code: 'switch_cancelled' });
        await expect(replacedByManual).resolves.toBeUndefined();

        expect(runSwitch).toHaveBeenCalledTimes(1);
        expect(emitSessionEvent).toHaveBeenCalledWith('sess_1', expect.objectContaining({
            type: 'connected_service_account_switch_deferral_superseded',
        }));
        expect(emitSessionEvent).toHaveBeenCalledWith('sess_1', expect.objectContaining({
            type: 'connected_service_account_switch_deferral_completed',
            reason: 'switch_cancelled',
        }));
    });

    it('defers quota pre-turn switchUntilIdle and runs before the next forwardable turn when idle is reached', async () => {
        const emitSessionEvent = vi.fn();
        const runSwitch = vi.fn(async () => {});
        const queue = createConnectedServiceSwitchDeferralQueue({
            timeoutMs: 60_000,
            disableDeferral: false,
            emitSessionEvent,
        });

        queue.recordTurnLifecycleEvent({ sessionId: 'sess_1', event: 'prompt_or_steer' });

        const pending = queue.requestSwitch({
            sessionId: 'sess_1',
            policy: 'defer_until_idle',
            source: 'automatic',
            target: target(),
            runSwitch,
        });

        expect(runSwitch).not.toHaveBeenCalled();
        expect(emitSessionEvent).toHaveBeenCalledWith('sess_1', expect.objectContaining({
            type: 'connected_service_account_switch_deferred',
            policy: 'defer_until_idle',
            awaitingBoundary: false,
        }));

        queue.recordTurnLifecycleEvent({ sessionId: 'sess_1', event: 'prompt_or_steer' });
        expect(runSwitch).not.toHaveBeenCalled();

        queue.recordTurnLifecycleEvent({ sessionId: 'sess_1', event: 'assistant_message_end' });
        await pending;
        expect(runSwitch).toHaveBeenCalledTimes(1);
    });

    it('settles a pending switch on session_restarting without emitting a cancelled/terminated event', async () => {
        const emitSessionEvent = vi.fn();
        const runSwitch = vi.fn(async () => {});
        const queue = createConnectedServiceSwitchDeferralQueue({
            timeoutMs: 60_000,
            disableDeferral: false,
            emitSessionEvent,
        });

        queue.recordTurnLifecycleEvent({ sessionId: 'sess_1', event: 'prompt_or_steer' });
        const pending = queue.requestSwitch({
            sessionId: 'sess_1',
            policy: 'defer_until_turn_boundary',
            source: 'automatic',
            target: target(),
            runSwitch,
        });

        queue.cancelSession('sess_1', 'session_restarting');
        await expect(pending).resolves.toBeUndefined();
        expect(runSwitch).not.toHaveBeenCalled();
        expect(emitSessionEvent).not.toHaveBeenCalledWith(
            'sess_1',
            expect.objectContaining({ type: 'connected_service_account_switch_deferral_completed' }),
        );
    });

    it('cancels pending switches on session termination and daemon shutdown with completion reasons', async () => {
        const emitSessionEvent = vi.fn();
        const runSwitch = vi.fn(async () => {});
        const queue = createConnectedServiceSwitchDeferralQueue({
            timeoutMs: 60_000,
            disableDeferral: false,
            emitSessionEvent,
        });

        queue.recordTurnLifecycleEvent({ sessionId: 'sess_1', event: 'prompt_or_steer' });
        const pending = queue.requestSwitch({
            sessionId: 'sess_1',
            policy: 'defer_until_turn_boundary',
            source: 'automatic',
            target: target(),
            runSwitch,
        });

        queue.cancelSession('sess_1', 'session_terminated');
        await expect(pending).rejects.toBeInstanceOf(ConnectedServiceSwitchDeferralConflictError);
        expect(runSwitch).not.toHaveBeenCalled();

        queue.recordTurnLifecycleEvent({ sessionId: 'sess_2', event: 'prompt_or_steer' });
        const pendingSecond = queue.requestSwitch({
            sessionId: 'sess_2',
            policy: 'defer_until_turn_boundary',
            source: 'automatic',
            target: target({ serviceId: 'anthropic' }),
            runSwitch,
        });
        queue.cancelAll('daemon_shutdown');
        await expect(pendingSecond).rejects.toBeInstanceOf(ConnectedServiceSwitchDeferralConflictError);

        expect(emitSessionEvent).toHaveBeenCalledWith('sess_1', expect.objectContaining({
            type: 'connected_service_account_switch_deferral_completed',
            reason: 'session_terminated',
        }));
        expect(emitSessionEvent).toHaveBeenCalledWith('sess_2', expect.objectContaining({
            type: 'connected_service_account_switch_deferral_completed',
            reason: 'daemon_shutdown',
        }));
    });
    it('resolves a signalled switch whose completion-event admission fails instead of reporting a rollback-safe failure', async () => {
        // POST-EFFECT SETTLEMENT: runSwitch has already emitted the irreversible restart signal. A
        // failure while ADMITTING the completion transcript event is missing evidence, not an
        // un-happened switch, so the deferred caller must never see it as a rollback-safe rejection.
        const emitSessionEvent = vi.fn(async (_sessionId: string, event: unknown) => {
            if ((event as { type?: string }).type === 'connected_service_account_switch_deferral_completed') {
                throw new Error('transcript_admission_failed');
            }
        });
        const runSwitch = vi.fn(async () => {});
        const queue = createConnectedServiceSwitchDeferralQueue({
            timeoutMs: 60_000,
            disableDeferral: false,
            emitSessionEvent,
        });

        queue.recordTurnLifecycleEvent({ sessionId: 'sess_1', event: 'prompt_or_steer' });
        const pending = queue.requestSwitch({
            sessionId: 'sess_1',
            policy: 'defer_until_turn_boundary',
            source: 'manual',
            target: target(),
            runSwitch,
        });

        queue.recordTurnLifecycleEvent({ sessionId: 'sess_1', event: 'assistant_message_end' });
        await expect(pending).resolves.toBeUndefined();
        expect(runSwitch).toHaveBeenCalledTimes(1);
    });

    it('preserves the forced-interruption witness when the restart it caused terminates the runner', async () => {
        // The forced boundary interrupted a LIVE user turn, then the restart signal killed the
        // runner. The exit observer cancels the session as `session_restarting` BEFORE the
        // continuation plan resolves; wiping the witness there silently loses the user's turn.
        const queue = createConnectedServiceSwitchDeferralQueue({
            timeoutMs: 60_000,
            disableDeferral: false,
        });

        queue.recordTurnLifecycleEvent({ sessionId: 'sess_1', event: 'prompt_or_steer' });
        const pending = queue.requestSwitch({
            sessionId: 'sess_1',
            policy: 'defer_until_turn_boundary',
            source: 'manual',
            target: target(),
            runSwitch: async () => {},
        });
        vi.advanceTimersByTime(60_000);
        await pending;
        expect(queue.getTurnLifecycleState('sess_1').forcedSwitchInterruptedLiveTurn).toBe(true);

        await queue.cancelSession('sess_1', 'session_restarting');

        expect(queue.getTurnLifecycleState('sess_1').forcedSwitchInterruptedLiveTurn).toBe(true);
        expect(queue.isTurnInFlight('sess_1')).toBe(false);
        // A genuine session teardown still clears everything.
        await queue.cancelSession('sess_1', 'session_terminated');
        expect(queue.getTurnLifecycleState('sess_1').forcedSwitchInterruptedLiveTurn).toBe(false);
    });

    it('unifies staged and committed daemon-service turn admissions with deferral and blocks stale terminals and idle witnesses', async () => {
        const runSwitch = vi.fn(async () => ({ restarted: true }));
        const queue = createConnectedServiceSwitchDeferralQueue({
            timeoutMs: 60_000,
            disableDeferral: false,
        });

        // Turn A is observed live, then Turn B is admitted through daemon services before task_started(turn-B).
        expect(queue.recordTurnLifecycleEvent({
            sessionId: 'sess_unified',
            event: 'task_started',
            turnId: 'turn-A',
        })).toBe(true);
        const token = queue.stageDaemonServiceTurnAdmission({
            sessionId: 'sess_unified',
            turnId: 'turn-B',
            trackedActiveTurnId: 'turn-A',
        });
        expect(token).not.toBeNull();
        expect(queue.getStagedDaemonServiceAdmissionTurnId('sess_unified')).toBe('turn-B');
        expect(queue.commitDaemonServiceTurnAdmission({
            sessionId: 'sess_unified',
            token: token!,
        })).toBe(true);
        expect(queue.getStagedDaemonServiceAdmissionTurnId('sess_unified')).toBeNull();
        expect(queue.isTurnInFlight('sess_unified')).toBe(true);

        const deferredSwitch = queue.requestSwitch({
            sessionId: 'sess_unified',
            policy: 'defer_until_turn_boundary',
            source: 'manual',
            target: target(),
            runSwitch,
        });
        expect(runSwitch).not.toHaveBeenCalled();

        // A stale terminal for turn-A cannot retire turn-B or settle the deferred restart.
        expect(queue.inspectTerminalTurn({
            sessionId: 'sess_unified',
            turnId: 'turn-A',
            trackedActiveTurnId: 'turn-B',
        })).toEqual({ status: 'mismatch', activeTurnId: 'turn-B' });
        expect(queue.recordTurnLifecycleEvent({
            sessionId: 'sess_unified',
            event: 'assistant_message_end',
            turnId: 'turn-A',
            trackedActiveTurnId: 'turn-B',
        })).toBe(false);
        expect(runSwitch).not.toHaveBeenCalled();

        // A requester source-cutover idle witness cannot retire turn-B before task_started(turn-B).
        expect(queue.captureIdleWitnessSnapshot({
            sessionId: 'sess_unified',
            trackedActiveTurnId: 'turn-B',
        }).allowed).toBe(false);

        // Current terminal for turn-B settles the deferred restart even if task_started(turn-B) never landed.
        expect(queue.recordTurnLifecycleEvent({
            sessionId: 'sess_unified',
            event: 'assistant_message_end',
            turnId: 'turn-B',
            trackedActiveTurnId: 'turn-B',
        })).toBe(true);
        await expect(deferredSwitch).resolves.toEqual({ restarted: true });
        expect(runSwitch).toHaveBeenCalledTimes(1);
    });

    it('rolls back aborted staged daemon-service admissions and rejects stale idle witnesses racing with task_started', async () => {
        const runSwitch = vi.fn(async () => ({ restarted: true }));
        const queue = createConnectedServiceSwitchDeferralQueue({
            timeoutMs: 60_000,
            disableDeferral: false,
        });

        const token = queue.stageDaemonServiceTurnAdmission({
            sessionId: 'sess_abort',
            turnId: 'turn-aborted',
            trackedActiveTurnId: null,
        });
        const deferredSwitch = queue.requestSwitch({
            sessionId: 'sess_abort',
            policy: 'defer_until_turn_boundary',
            source: 'manual',
            target: target(),
            runSwitch,
        });
        expect(runSwitch).not.toHaveBeenCalled();
        expect(queue.abortDaemonServiceTurnAdmission({
            sessionId: 'sess_abort',
            token: token!,
        })).toBe(true);
        await expect(deferredSwitch).resolves.toEqual({ restarted: true });
        expect(queue.isTurnInFlight('sess_abort')).toBe(false);

        // Idle witness snapshot captured before a racing task_started cannot clear the newer turn.
        expect(queue.recordTurnLifecycleEvent({
            sessionId: 'sess_race',
            event: 'task_started',
            turnId: 'turn-old',
        })).toBe(true);
        const snapshot = queue.captureIdleWitnessSnapshot({
            sessionId: 'sess_race',
            trackedActiveTurnId: 'turn-old',
        });
        expect(snapshot.allowed).toBe(true);
        expect(queue.recordTurnLifecycleEvent({
            sessionId: 'sess_race',
            event: 'task_started',
            turnId: 'turn-new',
        })).toBe(true);
        expect(queue.isIdleWitnessEpochCurrent('sess_race', snapshot.epoch)).toBe(false);
        expect(queue.recordTurnLifecycleEvent({
            sessionId: 'sess_race',
            event: 'prompt_or_steer',
            activeTurnIdWitness: null,
            expectedEpoch: snapshot.epoch,
            trackedActiveTurnId: 'turn-old',
        })).toBe(false);
        expect(queue.isTurnInFlight('sess_race')).toBe(true);
        expect(queue.inspectTerminalTurn({
            sessionId: 'sess_race',
            turnId: 'turn-new',
            trackedActiveTurnId: 'turn-new',
        })).toEqual({ status: 'boundary', activeTurnId: 'turn-new' });
    });

    it('downgrades a provisional forced timeout to completed_at_boundary when a real terminal arrives before admission on proceed or skip', async () => {
        for (const outcome of ['proceeded', 'skipped'] as const) {
            const emitSessionEvent = vi.fn();
            const queue = createConnectedServiceSwitchDeferralQueue({
                timeoutMs: 60_000,
                disableDeferral: false,
                emitSessionEvent,
            });
            let releaseRunSwitch!: () => void;
            const runSwitch = vi.fn(() => new Promise<string>((resolve) => {
                releaseRunSwitch = () => resolve(outcome);
            }));

            queue.recordTurnLifecycleEvent({ sessionId: 'sess_1', event: 'task_started', turnId: 'turn_1' });
            const pending = queue.requestSwitch({
                sessionId: 'sess_1',
                policy: 'defer_until_turn_boundary',
                source: 'manual',
                target: target(),
                runSwitch,
                resolveCompletionOutcome: (result) => (result === 'skipped' ? 'skipped' : 'proceeded'),
            });

            vi.advanceTimersByTime(60_000);
            expect(runSwitch).toHaveBeenCalledTimes(1);
            expect(queue.getTurnLifecycleState('sess_1').forcedSwitchInterruptedLiveTurn).toBe(true);

            // Real terminal event arrives after deferral timer but before signal admission commits.
            const accepted = queue.recordTurnLifecycleEvent({
                sessionId: 'sess_1',
                event: 'assistant_message_end',
                turnId: 'turn_1',
            });
            expect(accepted).toBe(true);
            expect(queue.getTurnLifecycleState('sess_1')).toMatchObject({
                inFlight: false,
                lastEvent: 'assistant_message_end',
                forcedSwitchInterruptedLiveTurn: false,
            });

            releaseRunSwitch();
            await expect(pending).resolves.toBe(outcome);

            expect(queue.getTurnLifecycleState('sess_1')).toMatchObject({
                inFlight: false,
                lastEvent: 'assistant_message_end',
                forcedSwitchInterruptedLiveTurn: false,
            });
            expect(emitSessionEvent).toHaveBeenCalledWith('sess_1', {
                type: 'connected_service_account_switch_deferral_completed',
                policy: 'defer_until_turn_boundary',
                reason: 'completed_at_boundary',
                outcome,
            });
        }
    });

    it('restores live-turn state without a stale interruption when a forced switch skips, fails, or hits CL-1 execution timeout', async () => {
        for (const mode of ['skip', 'throw', 'cl1_timeout'] as const) {
            const emitSessionEvent = vi.fn();
            const queue = createConnectedServiceSwitchDeferralQueue({
                timeoutMs: 60_000,
                disableDeferral: false,
                emitSessionEvent,
            });

            queue.recordTurnLifecycleEvent({ sessionId: 'sess_1', event: 'task_started', turnId: 'turn_1' });
            const pending = queue.requestSwitch({
                sessionId: 'sess_1',
                policy: 'defer_until_turn_boundary',
                source: 'manual',
                target: target(),
                runSwitch: async () => {
                    if (mode === 'skip') return { signaled: false };
                    if (mode === 'throw') throw new Error('signal_failed');
                    return await new Promise<void>(() => {});
                },
                resolveCompletionOutcome: (result) => (
                    (result as { signaled?: boolean } | undefined)?.signaled === false ? 'skipped' : 'proceeded'
                ),
            });

            if (mode === 'skip') {
                vi.advanceTimersByTime(60_000);
                await expect(pending).resolves.toEqual({ signaled: false });
                expect(emitSessionEvent).toHaveBeenCalledWith('sess_1', {
                    type: 'connected_service_account_switch_deferral_completed',
                    policy: 'defer_until_turn_boundary',
                    reason: 'aborted_after_timeout',
                    outcome: 'skipped',
                });
            } else if (mode === 'throw') {
                const rejection = expect(pending).rejects.toThrow('signal_failed');
                vi.advanceTimersByTime(60_000);
                await rejection;
            } else {
                const rejection = expect(pending).rejects.toMatchObject({
                    name: 'ConnectedServiceSwitchDeferralConflictError',
                    code: 'switch_execution_timeout',
                });
                vi.advanceTimersByTime(60_000);
                vi.advanceTimersByTime(60_000);
                await rejection;
                expect(emitSessionEvent).toHaveBeenCalledWith('sess_1', {
                    type: 'connected_service_account_switch_deferral_completed',
                    policy: 'defer_until_turn_boundary',
                    reason: 'aborted_after_timeout',
                    outcome: 'cancelled',
                });
            }

            expect(queue.getTurnLifecycleState('sess_1')).toMatchObject({
                inFlight: true,
                lastEvent: 'task_started',
                forcedSwitchInterruptedLiveTurn: false,
            });
        }
    });

    it('retains forced interruption across post-admission turn_cancelled and rejects stale turn ids during provisional forced close', async () => {
        const emitSessionEvent = vi.fn();
        const queue = createConnectedServiceSwitchDeferralQueue({
            timeoutMs: 60_000,
            disableDeferral: false,
            emitSessionEvent,
        });

        let releaseAfterCommit!: () => void;
        let commitBoundary!: () => void;
        queue.recordTurnLifecycleEvent({ sessionId: 'sess_1', event: 'task_started', turnId: 'turn_live' });
        const pending = queue.requestSwitch({
            sessionId: 'sess_1',
            policy: 'defer_until_turn_boundary',
            source: 'manual',
            target: target(),
            runSwitch: (_signal, context) => {
                commitBoundary = () => context?.commitForcedBoundary();
                return new Promise<void>((resolve) => {
                    releaseAfterCommit = resolve;
                });
            },
        });

        vi.advanceTimersByTime(60_000);

        // Stale terminal with mismatched turnId must be rejected and must NOT downgrade provisional close.
        expect(queue.recordTurnLifecycleEvent({
            sessionId: 'sess_1',
            event: 'assistant_message_end',
            turnId: 'turn_stale',
        })).toBe(false);
        expect(queue.getTurnLifecycleState('sess_1').forcedSwitchInterruptedLiveTurn).toBe(true);

        // Signal admission commits the forced boundary; signal-induced turn_cancelled and session_restarting preserve interruption.
        commitBoundary();
        expect(queue.recordTurnLifecycleEvent({
            sessionId: 'sess_1',
            event: 'turn_cancelled',
            turnId: 'turn_live',
        })).toBe(true);
        await queue.cancelSession('sess_1', 'session_restarting');

        releaseAfterCommit();
        await pending;

        expect(queue.getTurnLifecycleState('sess_1')).toMatchObject({
            inFlight: false,
            forcedSwitchInterruptedLiveTurn: true,
        });
        expect(emitSessionEvent).toHaveBeenCalledWith('sess_1', {
            type: 'connected_service_account_switch_deferral_completed',
            policy: 'defer_until_turn_boundary',
            reason: 'aborted_after_timeout',
            outcome: 'proceeded',
        });
    });

    it('downgrades a provisional forced boundary even when the matching terminal fails to clear its local marker', async () => {
        const emitSessionEvent = vi.fn();
        const queue = createConnectedServiceSwitchDeferralQueue({
            timeoutMs: 60_000,
            disableDeferral: false,
            emitSessionEvent,
        });

        let releaseRunSwitch!: () => void;
        queue.recordTurnLifecycleEvent({
            sessionId: 'sess_1',
            event: 'task_started',
            turnId: 'turn_1',
            trackedActiveTurnId: 'turn_1',
        });
        const pending = queue.requestSwitch({
            sessionId: 'sess_1',
            policy: 'defer_until_turn_boundary',
            source: 'manual',
            target: target(),
            runSwitch: () => new Promise<void>((resolve) => {
                releaseRunSwitch = resolve;
            }),
        });

        vi.advanceTimersByTime(60_000);
        expect(queue.recordTurnLifecycleEvent({
            sessionId: 'sess_1',
            event: 'assistant_message_end',
            turnId: 'turn_1',
            trackedActiveTurnId: 'turn_1',
            markerWriteFailed: true,
        })).toBe(true);
        expect(queue.isTrackedTurnClosed('sess_1', 'turn_1')).toBe(true);

        releaseRunSwitch();
        await pending;

        expect(queue.getTurnLifecycleState('sess_1').forcedSwitchInterruptedLiveTurn).toBe(false);
        expect(emitSessionEvent).toHaveBeenCalledWith('sess_1', {
            type: 'connected_service_account_switch_deferral_completed',
            policy: 'defer_until_turn_boundary',
            reason: 'completed_at_boundary',
            outcome: 'proceeded',
        });
    });

    it('restores live-turn state when a disableDeferral immediate switch skips without a real terminal', async () => {
        const queue = createConnectedServiceSwitchDeferralQueue({
            timeoutMs: 60_000,
            disableDeferral: true,
        });

        queue.recordTurnLifecycleEvent({ sessionId: 'sess_1', event: 'prompt_or_steer', turnId: 'turn_1' });
        await queue.requestSwitch({
            sessionId: 'sess_1',
            policy: 'defer_until_turn_boundary',
            source: 'manual',
            target: target(),
            runSwitch: async () => ({ signaled: false }),
            resolveCompletionOutcome: () => 'skipped',
        });

        expect(queue.getTurnLifecycleState('sess_1')).toMatchObject({
            inFlight: true,
            lastEvent: 'prompt_or_steer',
            forcedSwitchInterruptedLiveTurn: false,
        });
    });

    it('correlates runner-local fallback turns, rejects older and ID-less terminals, releases once, and keeps retained exact markers non-blocking', async () => {
        const queue = createConnectedServiceSwitchDeferralQueue({
            timeoutMs: 60_000,
            disableDeferral: false,
        });
        const runSwitch = vi.fn(async () => ({ signaled: true }));

        expect(queue.recordTurnLifecycleEvent({
            sessionId: 'sess_fallback',
            event: 'task_started',
            turnId: 'turn_current',
            trackedActiveTurnId: 'turn_current',
        })).toBe(true);

        const switchPromise = queue.requestSwitch({
            sessionId: 'sess_fallback',
            policy: 'defer_until_turn_boundary',
            source: 'manual',
            target: target(),
            runSwitch,
        });

        // Delayed older exact, delayed older fallback, and legacy ID-less terminals all stay deferred.
        expect(queue.recordTurnLifecycleEvent({
            sessionId: 'sess_fallback',
            event: 'assistant_message_end',
            turnId: 'turn_older',
            trackedActiveTurnId: 'turn_current',
        })).toBe(false);
        expect(queue.recordTurnLifecycleEvent({
            sessionId: 'sess_fallback',
            event: 'assistant_message_end',
            fallbackTurnId: 'turn_older',
            trackedActiveTurnId: 'turn_current',
        })).toBe(false);
        expect(queue.recordTurnLifecycleEvent({
            sessionId: 'sess_fallback',
            event: 'assistant_message_end',
            trackedActiveTurnId: 'turn_current',
        })).toBe(false);
        expect(runSwitch).not.toHaveBeenCalled();

        // Matching fallback terminal releases once and marks the retained disk marker closed.
        expect(queue.recordTurnLifecycleEvent({
            sessionId: 'sess_fallback',
            event: 'assistant_message_end',
            fallbackTurnId: 'turn_current',
            trackedActiveTurnId: 'turn_current',
            markerWriteFailed: true,
        })).toBe(true);
        await expect(switchPromise).resolves.toEqual({ signaled: true });
        expect(runSwitch).toHaveBeenCalledTimes(1);
        expect(queue.isTrackedTurnClosed('sess_fallback', 'turn_current')).toBe(true);

        // Duplicate fallback terminal is rejected; recovered exact terminal can repair the marker without re-releasing.
        expect(queue.recordTurnLifecycleEvent({
            sessionId: 'sess_fallback',
            event: 'assistant_message_end',
            fallbackTurnId: 'turn_current',
            trackedActiveTurnId: 'turn_current',
            markerWriteFailed: true,
        })).toBe(false);
        expect(queue.inspectTerminalTurn({
            sessionId: 'sess_fallback',
            turnId: 'turn_current',
            trackedActiveTurnId: 'turn_current',
        })).toEqual({ status: 'marker_retry', activeTurnId: null });
        expect(queue.recordTurnLifecycleEvent({
            sessionId: 'sess_fallback',
            event: 'assistant_message_end',
            turnId: 'turn_current',
            trackedActiveTurnId: 'turn_current',
            markerWriteFailed: false,
        })).toBe(true);
        expect(queue.isTrackedTurnClosed('sess_fallback', 'turn_current')).toBe(false);
        expect(runSwitch).toHaveBeenCalledTimes(1);
    });

    it('keeps a provisional forced boundary across a same-turn task_started so a matching terminal before admission downgrades cleanly and a skip restores task_started', async () => {
        for (const mode of ['terminal_before_admission', 'idless_then_task_started_terminal', 'skipped_without_terminal'] as const) {
            const emitSessionEvent = vi.fn();
            const queue = createConnectedServiceSwitchDeferralQueue({
                timeoutMs: 60_000,
                disableDeferral: false,
                emitSessionEvent,
            });
            let releaseRunSwitch!: () => void;

            if (mode === 'idless_then_task_started_terminal') {
                queue.recordTurnLifecycleEvent({ sessionId: 'sess_1', event: 'prompt_or_steer' });
            } else {
                queue.recordTurnLifecycleEvent({ sessionId: 'sess_1', event: 'prompt_or_steer', turnId: 'turn_1' });
            }

            const switched = queue.requestSwitch({
                sessionId: 'sess_1',
                policy: 'defer_until_turn_boundary',
                source: 'manual',
                target: target(),
                runSwitch: () => new Promise<{ signaled: boolean }>((resolve) => {
                    releaseRunSwitch = () => resolve({ signaled: mode !== 'skipped_without_terminal' });
                }),
                resolveCompletionOutcome: (result) => (
                    (result as { signaled?: boolean } | undefined)?.signaled === false ? 'skipped' : 'proceeded'
                ),
            });

            vi.advanceTimersByTime(60_000);
            expect(queue.getTurnLifecycleState('sess_1').forcedSwitchInterruptedLiveTurn).toBe(true);
            expect(queue.isTrackedTurnClosed('sess_1', 'turn_1')).toBe(false);

            // Same-turn provider start after the deferral timer must keep the provisional forced boundary.
            expect(queue.recordTurnLifecycleEvent({
                sessionId: 'sess_1',
                event: 'task_started',
                turnId: 'turn_1',
            })).toBe(true);
            expect(queue.isTurnInFlight('sess_1')).toBe(false);
            expect(queue.getActiveTurnId('sess_1')).toBe('turn_1');
            expect(queue.getForcedInterruptedTurnOriginId('sess_1')).toBe('turn_1');
            expect(queue.getTurnLifecycleState('sess_1')).toMatchObject({
                inFlight: false,
                hasProviderActivityThisTurn: true,
                forcedSwitchInterruptedLiveTurn: true,
            });

            if (mode !== 'skipped_without_terminal') {
                expect(queue.recordTurnLifecycleEvent({
                    sessionId: 'sess_1',
                    event: 'assistant_message_end',
                    turnId: 'turn_1',
                    trackedActiveTurnId: 'turn_1',
                    markerPersistencePending: true,
                })).toBe(true);
                expect(queue.getTurnLifecycleState('sess_1').forcedSwitchInterruptedLiveTurn).toBe(false);
                expect(queue.getForcedInterruptedTurnOriginId('sess_1')).toBeNull();
                expect(queue.isTrackedTurnClosed('sess_1', 'turn_1')).toBe(true);
                queue.recordTerminalMarkerOutcome({
                    sessionId: 'sess_1',
                    turnId: 'turn_1',
                    trackedActiveTurnId: 'turn_1',
                    markerWriteFailed: false,
                });
                expect(queue.isTrackedTurnClosed('sess_1', 'turn_1')).toBe(false);
            }

            releaseRunSwitch();
            await switched;

            if (mode === 'skipped_without_terminal') {
                expect(queue.getTurnLifecycleState('sess_1')).toMatchObject({
                    inFlight: true,
                    lastEvent: 'task_started',
                    hasProviderActivityThisTurn: true,
                    forcedSwitchInterruptedLiveTurn: false,
                });
                expect(queue.getActiveTurnId('sess_1')).toBe('turn_1');
                expect(queue.getForcedInterruptedTurnOriginId('sess_1')).toBeNull();
            } else {
                expect(queue.getTurnLifecycleState('sess_1')).toMatchObject({
                    inFlight: false,
                    lastEvent: 'assistant_message_end',
                    forcedSwitchInterruptedLiveTurn: false,
                });
                expect(emitSessionEvent).toHaveBeenCalledWith('sess_1', {
                    type: 'connected_service_account_switch_deferral_completed',
                    policy: 'defer_until_turn_boundary',
                    reason: 'completed_at_boundary',
                    outcome: 'proceeded',
                });
            }
        }
    });

    it('tracks forced interrupted origin from live custody, protects legacy ID-less boundaries from stale terminals, and exposes held/failed terminal closure', async () => {
        const queue = createConnectedServiceSwitchDeferralQueue({
            timeoutMs: 60_000,
            disableDeferral: false,
        });

        // Close an older identified turn with held marker persistence, then mark the write failed.
        queue.recordTurnLifecycleEvent({ sessionId: 'sess_1', event: 'task_started', turnId: 'turn_old' });
        queue.recordTurnLifecycleEvent({
            sessionId: 'sess_1',
            event: 'assistant_message_end',
            turnId: 'turn_old',
            trackedActiveTurnId: 'turn_old',
            markerPersistencePending: true,
        });
        expect(queue.isTrackedTurnClosed('sess_1', 'turn_old')).toBe(true);
        queue.recordTerminalMarkerOutcome({
            sessionId: 'sess_1',
            turnId: 'turn_old',
            trackedActiveTurnId: 'turn_old',
            markerWriteFailed: true,
        });
        expect(queue.inspectTerminalTurn({
            sessionId: 'sess_1',
            turnId: 'turn_old',
            trackedActiveTurnId: 'turn_old',
        })).toEqual({ status: 'marker_retry', activeTurnId: null });
        expect(queue.isTrackedTurnClosed('sess_1', 'turn_old')).toBe(true);

        // Start a legacy ID-less turn and let a forced switch time out.
        queue.recordTurnLifecycleEvent({ sessionId: 'sess_1', event: 'prompt_or_steer' });
        expect(queue.isTrackedTurnClosed('sess_1', 'turn_old')).toBe(false);
        let commitBoundary!: () => void;
        let releaseSwitch!: () => void;
        const pending = queue.requestSwitch({
            sessionId: 'sess_1',
            policy: 'defer_until_turn_boundary',
            source: 'manual',
            target: target(),
            runSwitch: (_signal, context) => {
                commitBoundary = () => context?.commitForcedBoundary();
                return new Promise<void>((resolve) => {
                    releaseSwitch = resolve;
                });
            },
        });

        vi.advanceTimersByTime(60_000);
        // Stale terminal from turn_old must NOT clear or downgrade the newer ID-less provisional boundary.
        expect(queue.recordTurnLifecycleEvent({
            sessionId: 'sess_1',
            event: 'assistant_message_end',
            turnId: 'turn_old',
        })).toBe(false);
        expect(queue.getTurnLifecycleState('sess_1').forcedSwitchInterruptedLiveTurn).toBe(true);
        expect(queue.getForcedInterruptedTurnOriginId('sess_1')).toBeNull();

        commitBoundary();
        await queue.cancelSession('sess_1', 'session_restarting');
        releaseSwitch();
        await pending;

        expect(queue.getTurnLifecycleState('sess_1').forcedSwitchInterruptedLiveTurn).toBe(true);
        expect(queue.getForcedInterruptedTurnOriginId('sess_1')).toBeNull();

        // Missing-runner completion clears both forcedSwitchInterruptedLiveTurn and forcedInterruptedTurnOriginId.
        queue.recordTurnLifecycleEvent({ sessionId: 'sess_1', event: 'prompt_or_steer', turnId: 'turn_missing' });
        let releaseMissing!: () => void;
        const pendingMissing = queue.requestSwitch({
            sessionId: 'sess_1',
            policy: 'defer_until_turn_boundary',
            source: 'manual',
            target: target({ generation: 2 }),
            runSwitch: () => new Promise<void>((resolve) => {
                releaseMissing = resolve;
            }),
            resolveCompletionOutcome: () => ({ outcome: 'proceeded', interruptedLiveTurn: false }),
        });
        vi.advanceTimersByTime(60_000);
        expect(queue.getForcedInterruptedTurnOriginId('sess_1')).toBe('turn_missing');
        releaseMissing();
        await pendingMissing;
        expect(queue.getTurnLifecycleState('sess_1').forcedSwitchInterruptedLiveTurn).toBe(false);
        expect(queue.getForcedInterruptedTurnOriginId('sess_1')).toBeNull();

        // Next identified turn clears prior interruption and records its own forced origin at commit.
        queue.recordTurnLifecycleEvent({ sessionId: 'sess_1', event: 'prompt_or_steer', turnId: 'turn_new' });
        expect(queue.getTurnLifecycleState('sess_1').forcedSwitchInterruptedLiveTurn).toBe(false);
        expect(queue.getForcedInterruptedTurnOriginId('sess_1')).toBeNull();
        let commitNew!: () => void;
        let releaseNew!: () => void;
        const pendingNew = queue.requestSwitch({
            sessionId: 'sess_1',
            policy: 'defer_until_turn_boundary',
            source: 'manual',
            target: target({ generation: 3 }),
            runSwitch: (_signal, context) => {
                commitNew = () => context?.commitForcedBoundary();
                return new Promise<void>((resolve) => {
                    releaseNew = resolve;
                });
            },
        });
        vi.advanceTimersByTime(60_000);
        commitNew();
        queue.recordTurnLifecycleEvent({ sessionId: 'sess_1', event: 'turn_cancelled', turnId: 'turn_new' });
        await queue.cancelSession('sess_1', 'session_restarting');
        // Older stale terminal after restart/retirement must still be rejected and leave committed custody intact.
        expect(queue.recordTurnLifecycleEvent({
            sessionId: 'sess_1',
            event: 'assistant_message_end',
            turnId: 'turn_old',
        })).toBe(false);
        releaseNew();
        await pendingNew;

        expect(queue.getTurnLifecycleState('sess_1').forcedSwitchInterruptedLiveTurn).toBe(true);
        expect(queue.getForcedInterruptedTurnOriginId('sess_1')).toBe('turn_new');
    });

    it('advances monotonic turn lifecycle sequences across turn boundaries while preserving them across clean restarts and same-turn task_started', async () => {
        const queue = createConnectedServiceSwitchDeferralQueue({
            timeoutMs: 60_000,
            disableDeferral: false,
        });

        expect(queue.getTurnLifecycleSequence('sess_seq')).toBe(0);

        expect(queue.recordTurnLifecycleEvent({
            sessionId: 'sess_seq',
            event: 'prompt_or_steer',
            turnId: 'turn-a',
        })).toBe(true);
        const seqAfterPromptA = queue.getTurnLifecycleSequence('sess_seq');
        expect(seqAfterPromptA).toBeGreaterThan(0);

        // Same-turn task_started continues turn A without superseding prompt_or_steer custody.
        expect(queue.recordTurnLifecycleEvent({
            sessionId: 'sess_seq',
            event: 'task_started',
            turnId: 'turn-a',
        })).toBe(true);
        expect(queue.getTurnLifecycleSequence('sess_seq')).toBe(seqAfterPromptA);

        // Terminal boundary advances the sequence; marker outcome and mismatch do not.
        expect(queue.recordTurnLifecycleEvent({
            sessionId: 'sess_seq',
            event: 'assistant_message_end',
            turnId: 'turn-a',
            trackedActiveTurnId: 'turn-a',
            markerPersistencePending: true,
        })).toBe(true);
        const seqAfterTerminalA = queue.getTurnLifecycleSequence('sess_seq');
        expect(seqAfterTerminalA).toBeGreaterThan(seqAfterPromptA);

        queue.recordTerminalMarkerOutcome({
            sessionId: 'sess_seq',
            turnId: 'turn-a',
            trackedActiveTurnId: 'turn-a',
            markerWriteFailed: true,
        });
        expect(queue.getTurnLifecycleSequence('sess_seq')).toBe(seqAfterTerminalA);

        // Marker retry and mismatched terminals do not advance the sequence.
        expect(queue.recordTurnLifecycleEvent({
            sessionId: 'sess_seq',
            event: 'assistant_message_end',
            turnId: 'turn-a',
            trackedActiveTurnId: 'turn-a',
            markerWriteFailed: false,
        })).toBe(true);
        expect(queue.getTurnLifecycleSequence('sess_seq')).toBe(seqAfterTerminalA);
        expect(queue.recordTurnLifecycleEvent({
            sessionId: 'sess_seq',
            event: 'assistant_message_end',
            turnId: 'turn-stale',
        })).toBe(false);
        expect(queue.getTurnLifecycleSequence('sess_seq')).toBe(seqAfterTerminalA);

        // Clean restart preserves sequence so A's eligible recovery effects still settle.
        await queue.cancelSession('sess_seq', 'session_restarting');
        expect(queue.getTurnLifecycleSequence('sess_seq')).toBe(seqAfterTerminalA);

        // A provisional admission that aborts leaves A current. A committed turn supersedes it.
        const stagedToken = queue.stageDaemonServiceTurnAdmission({
            sessionId: 'sess_seq',
            turnId: 'turn-b',
        });
        expect(stagedToken).not.toBeNull();
        expect(queue.getTurnLifecycleSequence('sess_seq')).toBe(seqAfterTerminalA);
        expect(queue.abortDaemonServiceTurnAdmission({
            sessionId: 'sess_seq',
            token: stagedToken!,
        })).toBe(true);
        expect(queue.getTurnLifecycleSequence('sess_seq')).toBe(seqAfterTerminalA);

        const committedToken = queue.stageDaemonServiceTurnAdmission({
            sessionId: 'sess_seq',
            turnId: 'turn-b',
        });
        expect(committedToken).not.toBeNull();
        expect(queue.commitDaemonServiceTurnAdmission({
            sessionId: 'sess_seq',
            token: committedToken!,
        })).toBe(true);
        const seqAfterCommittedB = queue.getTurnLifecycleSequence('sess_seq');
        expect(seqAfterCommittedB).toBeGreaterThan(seqAfterTerminalA);

        expect(queue.recordTurnLifecycleEvent({
            sessionId: 'sess_seq',
            event: 'task_started',
            turnId: 'turn-c',
        })).toBe(true);
        const seqAfterTaskC = queue.getTurnLifecycleSequence('sess_seq');
        expect(seqAfterTaskC).toBeGreaterThan(seqAfterCommittedB);

        // Session termination and daemon shutdown clear the sequence.
        await queue.cancelSession('sess_seq', 'session_terminated');
        expect(queue.getTurnLifecycleSequence('sess_seq')).toBe(0);

        expect(queue.recordTurnLifecycleEvent({
            sessionId: 'sess_seq',
            event: 'prompt_or_steer',
            turnId: 'turn-d',
        })).toBe(true);
        expect(queue.getTurnLifecycleSequence('sess_seq')).toBeGreaterThan(0);
        await queue.cancelAll('daemon_shutdown');
        expect(queue.getTurnLifecycleSequence('sess_seq')).toBe(0);
    });
});
