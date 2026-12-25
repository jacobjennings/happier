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

    // Two terminal turn events land back-to-back (e.g. an assistant_message_end immediately followed
    // by a turn_cancelled) within the window where runSwitch is awaited but has not yet settled the
    // pending. The executing flag must be claimed synchronously at entry so the second event is a
    // no-op — otherwise runSwitch (a SIGTERM/restart signal) fires twice and the completion event is
    // double-emitted.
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
    const runSwitch = vi.fn(() => new Promise<void>(() => {}));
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

    vi.advanceTimersByTime(60_000);
    await outcome;
    expect(emitSessionEvent).toHaveBeenCalledWith('sess_1', expect.objectContaining({
      type: 'connected_service_account_switch_deferral_completed',
      reason: 'aborted_after_timeout',
      outcome: 'cancelled',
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

  it('closes the in-flight turn at a forced boundary when the deferral timeout fires (no silent mid-stream kill)', async () => {
    // Lane F deferral-timeout escape hatch: when the boundary never arrives within the timeout the
    // switch is forced, but the turn must be closed cleanly first so downstream (and the managed-
    // server release in-flight-turn guard) sees a quiesced turn rather than an indefinitely stuck
    // in-flight flag that would either wedge the forced switch or leak the old server.
    const emitSessionEvent = vi.fn();
    const runSwitch = vi.fn(async () => {});
    const queue = createConnectedServiceSwitchDeferralQueue({
      timeoutMs: 60_000,
      disableDeferral: false,
      emitSessionEvent,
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
    expect(emitSessionEvent).toHaveBeenCalledWith('sess_1', expect.objectContaining({
      type: 'connected_service_account_switch_deferral_completed',
      reason: 'aborted_after_timeout',
      outcome: 'proceeded',
    }));
    // The forced switch closed the turn at a (forced) boundary instead of leaving it mid-stream.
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

  it('emits outcome=skipped and restores live turn state when resolveCompletionOutcome reports skipped after timeout', async () => {
    const emitSessionEvent = vi.fn();
    const runSwitch = vi.fn(async () => ({ signaled: false }));
    const queue = createConnectedServiceSwitchDeferralQueue({
      timeoutMs: 60_000,
      disableDeferral: false,
      emitSessionEvent,
    });

    queue.recordTurnLifecycleEvent({ sessionId: 'sess_1', turnId: 'turn-1', event: 'task_started' });

    const pending = queue.requestSwitch({
      sessionId: 'sess_1',
      policy: 'defer_until_turn_boundary',
      source: 'automatic',
      target: target(),
      runSwitch,
      resolveCompletionOutcome: (result) => (
        (result as { signaled?: boolean } | null | undefined)?.signaled === false ? 'skipped' : 'proceeded'
      ),
    });

    vi.advanceTimersByTime(60_000);
    await expect(pending).resolves.toEqual({ signaled: false });

    expect(runSwitch).toHaveBeenCalledTimes(1);
    expect(emitSessionEvent).toHaveBeenCalledWith('sess_1', expect.objectContaining({
      type: 'connected_service_account_switch_deferral_completed',
      reason: 'aborted_after_timeout',
      outcome: 'skipped',
    }));
    expect(queue.isTurnInFlight('sess_1')).toBe(true);
    expect(queue.getTurnLifecycleState('sess_1').forcedSwitchInterruptedLiveTurn).toBe(false);
    expect(queue.recordTurnLifecycleEvent({ sessionId: 'sess_1', turnId: 'turn-1', event: 'assistant_message_end' })).toBe(true);
    expect(queue.isTurnInFlight('sess_1')).toBe(false);
  });

  it('emits outcome=skipped at a clean turn boundary when resolveCompletionOutcome reports skipped', async () => {
    const emitSessionEvent = vi.fn();
    const runSwitch = vi.fn(async () => ({ signaled: false }));
    const queue = createConnectedServiceSwitchDeferralQueue({
      timeoutMs: 60_000,
      disableDeferral: false,
      emitSessionEvent,
    });

    queue.recordTurnLifecycleEvent({ sessionId: 'sess_1', event: 'task_started' });
    const pending = queue.requestSwitch({
      sessionId: 'sess_1',
      policy: 'defer_until_turn_boundary',
      source: 'automatic',
      target: target(),
      runSwitch,
      resolveCompletionOutcome: () => 'skipped',
    });

    queue.recordTurnLifecycleEvent({ sessionId: 'sess_1', event: 'assistant_message_end' });
    await expect(pending).resolves.toEqual({ signaled: false });

    expect(emitSessionEvent).toHaveBeenCalledWith('sess_1', expect.objectContaining({
      type: 'connected_service_account_switch_deferral_completed',
      reason: 'completed_at_boundary',
      outcome: 'skipped',
    }));
  });

  it('does not record a forced-boundary interruption when the deferral timeout fires while the session is idle', async () => {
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
    expect(queue.isTurnInFlight('sess_1')).toBe(false);
    expect(queue.getTurnLifecycleState('sess_1').forcedSwitchInterruptedLiveTurn).toBe(true);
  });

  it('waits past the default 60s timeout for a true turn boundary when deferralTimeoutMs is null', async () => {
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
      target: target({ serviceId: 'antigravity', profileId: 'default' }),
      deferralTimeoutMs: null,
      runSwitch,
    });

    vi.advanceTimersByTime(600_000);
    await Promise.resolve();
    expect(runSwitch).not.toHaveBeenCalled();
    expect(queue.isTurnInFlight('sess_1')).toBe(true);
    expect(queue.getTurnLifecycleState('sess_1').forcedSwitchInterruptedLiveTurn).toBe(false);

    queue.recordTurnLifecycleEvent({ sessionId: 'sess_1', event: 'assistant_message_end' });
    await pending;

    expect(runSwitch).toHaveBeenCalledTimes(1);
    expect(queue.getTurnLifecycleState('sess_1').forcedSwitchInterruptedLiveTurn).toBe(false);
    expect(emitSessionEvent).toHaveBeenCalledWith('sess_1', expect.objectContaining({
      type: 'connected_service_account_switch_deferral_completed',
      reason: 'completed_at_boundary',
    }));
  });

  it('lets a manual switch replace a same-target background restart waiting without a timeout', async () => {
    const queue = createConnectedServiceSwitchDeferralQueue({ timeoutMs: 60_000, disableDeferral: false });
    const switchTarget = target();
    const sessionId = 'sess_1';
    const runBackground = vi.fn(async () => 'background');
    const runManual = vi.fn(async () => 'manual');
    queue.recordTurnLifecycleEvent({ sessionId, event: 'task_started' });

    const background = queue.requestSwitch({
      sessionId,
      policy: 'defer_until_turn_boundary',
      source: 'automatic',
      target: switchTarget,
      deferralTimeoutMs: null,
      runSwitch: runBackground,
    });
    const superseded = expect(background).rejects.toMatchObject({ code: 'switch_cancelled' });
    const manual = queue.requestSwitch({
      sessionId,
      policy: 'defer_until_turn_boundary',
      source: 'manual',
      target: switchTarget,
      runSwitch: runManual,
    });

    await vi.advanceTimersByTimeAsync(60_000);
    await expect(manual).resolves.toBe('manual');
    await superseded;
    expect(runBackground).not.toHaveBeenCalled();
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

    // A connected-service forced restart applies the deferred switch via respawn: the pending settles
    // (no leak) and NO deferral_completed/cancelled event is emitted — emitting one would misleadingly
    // read as "Account switch cancelled" exactly while the session is restarting (the exit-143 RCA).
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

  it('downgrades a provisional forced timeout to completed_at_boundary and clears the interruption marker when assistant_message_end arrives before commit', async () => {
    const emitSessionEvent = vi.fn();
    let releaseSkipped!: (value: { signaled: boolean }) => void;
    const skippedPromise = new Promise<{ signaled: boolean }>((resolve) => {
      releaseSkipped = resolve;
    });
    const queue = createConnectedServiceSwitchDeferralQueue({
      timeoutMs: 1_000,
      disableDeferral: false,
      emitSessionEvent,
    });

    // Subcase A: turn finishes after wait timeout, then switch skips -> turn stays closed with no interruption marker
    queue.recordTurnLifecycleEvent({ sessionId: 'sess_1', turnId: 'turn-1', event: 'task_started' });
    const skippedPending = queue.requestSwitch({
      sessionId: 'sess_1',
      policy: 'defer_until_turn_boundary',
      source: 'automatic',
      target: target({ generation: 1 }),
      runSwitch: async () => await skippedPromise,
      resolveCompletionOutcome: (result) => (
        (result as { signaled?: boolean } | null | undefined)?.signaled === false ? 'skipped' : 'proceeded'
      ),
    });

    vi.advanceTimersByTime(1_000);
    expect(queue.getTurnLifecycleState('sess_1').forcedSwitchInterruptedLiveTurn).toBe(true);

    expect(queue.recordTurnLifecycleEvent({ sessionId: 'sess_1', turnId: 'turn-1', event: 'assistant_message_end' })).toBe(true);
    expect(queue.isTurnInFlight('sess_1')).toBe(false);
    expect(queue.getTurnLifecycleState('sess_1')).toMatchObject({
      inFlight: false,
      lastEvent: 'assistant_message_end',
      forcedSwitchInterruptedLiveTurn: false,
    });

    releaseSkipped({ signaled: false });
    await expect(skippedPending).resolves.toEqual({ signaled: false });
    expect(queue.isTurnInFlight('sess_1')).toBe(false);
    expect(queue.getTurnLifecycleState('sess_1')).toMatchObject({
      inFlight: false,
      lastEvent: 'assistant_message_end',
      forcedSwitchInterruptedLiveTurn: false,
    });
    expect(emitSessionEvent).toHaveBeenCalledWith('sess_1', expect.objectContaining({
      type: 'connected_service_account_switch_deferral_completed',
      reason: 'completed_at_boundary',
      outcome: 'skipped',
    }));

    // Subcase B: turn finishes after wait timeout, then switch proceeds -> completed_at_boundary + proceeded, no interruption marker
    emitSessionEvent.mockClear();
    let releaseProceeded!: (value: { signaled: boolean }) => void;
    const proceededPromise = new Promise<{ signaled: boolean }>((resolve) => {
      releaseProceeded = resolve;
    });
    queue.recordTurnLifecycleEvent({ sessionId: 'sess_1', turnId: 'turn-2', event: 'task_started' });
    const proceededPending = queue.requestSwitch({
      sessionId: 'sess_1',
      policy: 'defer_until_turn_boundary',
      source: 'automatic',
      target: target({ generation: 2 }),
      runSwitch: async () => await proceededPromise,
      resolveCompletionOutcome: (result) => (
        (result as { signaled?: boolean } | null | undefined)?.signaled === false ? 'skipped' : 'proceeded'
      ),
    });

    vi.advanceTimersByTime(1_000);
    expect(queue.recordTurnLifecycleEvent({ sessionId: 'sess_1', turnId: 'turn-2', event: 'assistant_message_end' })).toBe(true);
    expect(queue.getTurnLifecycleState('sess_1').forcedSwitchInterruptedLiveTurn).toBe(false);

    releaseProceeded({ signaled: true });
    await expect(proceededPending).resolves.toEqual({ signaled: true });
    expect(queue.getTurnLifecycleState('sess_1').forcedSwitchInterruptedLiveTurn).toBe(false);
    expect(emitSessionEvent).toHaveBeenCalledWith('sess_1', expect.objectContaining({
      type: 'connected_service_account_switch_deferral_completed',
      reason: 'completed_at_boundary',
      outcome: 'proceeded',
    }));
    expect(emitSessionEvent).not.toHaveBeenCalledWith('sess_1', expect.objectContaining({
      type: 'connected_service_account_switch_deferral_completed',
      reason: 'aborted_after_timeout',
    }));
  });

  it('preserves aborted_after_timeout when commitForcedBoundary is called before a dying runner emits turn_cancelled, and clears ownership if the switch still skips', async () => {
    const emitSessionEvent = vi.fn();
    const queue = createConnectedServiceSwitchDeferralQueue({
      timeoutMs: 1_000,
      disableDeferral: false,
      emitSessionEvent,
    });

    // Committed forced interruption stays aborted_after_timeout even if turn_cancelled arrives before runSwitch settles.
    let releaseCommitted!: (value: { signaled: boolean }) => void;
    const committedPromise = new Promise<{ signaled: boolean }>((resolve) => {
      releaseCommitted = resolve;
    });
    queue.recordTurnLifecycleEvent({ sessionId: 'sess_1', turnId: 'turn-3', event: 'task_started' });
    const committedPending = queue.requestSwitch({
      sessionId: 'sess_1',
      policy: 'defer_until_turn_boundary',
      source: 'automatic',
      target: target({ generation: 3 }),
      runSwitch: async (context) => {
        context?.commitForcedBoundary();
        return await committedPromise;
      },
      resolveCompletionOutcome: (result) => (
        (result as { signaled?: boolean } | null | undefined)?.signaled === false ? 'skipped' : 'proceeded'
      ),
    });

    vi.advanceTimersByTime(1_000);
    expect(queue.recordTurnLifecycleEvent({ sessionId: 'sess_1', turnId: 'turn-3', event: 'turn_cancelled' })).toBe(true);
    expect(queue.getTurnLifecycleState('sess_1').forcedSwitchInterruptedLiveTurn).toBe(true);

    releaseCommitted({ signaled: true });
    await expect(committedPending).resolves.toEqual({ signaled: true });
    expect(queue.getTurnLifecycleState('sess_1').forcedSwitchInterruptedLiveTurn).toBe(true);
    expect(emitSessionEvent).toHaveBeenCalledWith('sess_1', expect.objectContaining({
      type: 'connected_service_account_switch_deferral_completed',
      reason: 'aborted_after_timeout',
      outcome: 'proceeded',
    }));

    // If a switch commits at admission but still skips after a terminal event moved version, it must not leak forcedSwitchInterruptedLiveTurn.
    emitSessionEvent.mockClear();
    let releaseSkippedAfterCommit!: (value: { signaled: boolean }) => void;
    const skippedAfterCommitPromise = new Promise<{ signaled: boolean }>((resolve) => {
      releaseSkippedAfterCommit = resolve;
    });
    queue.recordTurnLifecycleEvent({ sessionId: 'sess_1', turnId: 'turn-4', event: 'task_started' });
    const skippedAfterCommitPending = queue.requestSwitch({
      sessionId: 'sess_1',
      policy: 'defer_until_turn_boundary',
      source: 'automatic',
      target: target({ generation: 4 }),
      runSwitch: async (context) => {
        context?.commitForcedBoundary();
        return await skippedAfterCommitPromise;
      },
      resolveCompletionOutcome: (result) => (
        (result as { signaled?: boolean } | null | undefined)?.signaled === false ? 'skipped' : 'proceeded'
      ),
    });

    vi.advanceTimersByTime(1_000);
    expect(queue.recordTurnLifecycleEvent({ sessionId: 'sess_1', turnId: 'turn-4', event: 'assistant_message_end' })).toBe(true);
    releaseSkippedAfterCommit({ signaled: false });
    await expect(skippedAfterCommitPending).resolves.toEqual({ signaled: false });
    expect(queue.isTurnInFlight('sess_1')).toBe(false);
    expect(queue.getTurnLifecycleState('sess_1').forcedSwitchInterruptedLiveTurn).toBe(false);
  });

  it('preserves the provisional forced boundary across same-turn provider starts, restores live state on skip, and rejects stale terminals against a newer turn', async () => {
    const emitSessionEvent = vi.fn();
    const queue = createConnectedServiceSwitchDeferralQueue({
      timeoutMs: 1_000,
      disableDeferral: false,
      emitSessionEvent,
    });

    // Subcase A: prompt_or_steer -> timeout -> same-turn task_started -> matching assistant_message_end before admission -> completed_at_boundary
    let releaseProceeded!: (value: { signaled: boolean }) => void;
    const proceededPromise = new Promise<{ signaled: boolean }>((resolve) => {
      releaseProceeded = resolve;
    });
    queue.recordTurnLifecycleEvent({ sessionId: 'sess_1', turnId: 'turn-same', event: 'prompt_or_steer' });
    const proceededPending = queue.requestSwitch({
      sessionId: 'sess_1',
      policy: 'defer_until_turn_boundary',
      source: 'automatic',
      target: target({ generation: 1 }),
      runSwitch: async () => await proceededPromise,
      resolveCompletionOutcome: (result) => (
        (result as { signaled?: boolean } | null | undefined)?.signaled === false ? 'skipped' : 'proceeded'
      ),
    });

    vi.advanceTimersByTime(1_000);
    expect(queue.getTurnLifecycleState('sess_1')).toMatchObject({
      inFlight: false,
      forcedSwitchInterruptedLiveTurn: true,
    });

    expect(queue.recordTurnLifecycleEvent({ sessionId: 'sess_1', turnId: 'turn-same', event: 'task_started' })).toBe(true);
    expect(queue.getActiveTurnId('sess_1')).toBe('turn-same');
    expect(queue.getTurnLifecycleState('sess_1')).toMatchObject({
      inFlight: false,
      hasProviderActivityThisTurn: true,
      forcedSwitchInterruptedLiveTurn: true,
    });

    // Stale terminal from a different turn is rejected without clearing the provisional boundary.
    expect(queue.recordTurnLifecycleEvent({ sessionId: 'sess_1', turnId: 'turn-other', event: 'assistant_message_end' })).toBe(false);
    expect(queue.getTurnLifecycleState('sess_1').forcedSwitchInterruptedLiveTurn).toBe(true);

    // Matching terminal downgrades to completed_at_boundary.
    expect(queue.recordTurnLifecycleEvent({ sessionId: 'sess_1', turnId: 'turn-same', event: 'assistant_message_end' })).toBe(true);
    expect(queue.getTurnLifecycleState('sess_1')).toMatchObject({
      inFlight: false,
      lastEvent: 'assistant_message_end',
      forcedSwitchInterruptedLiveTurn: false,
    });

    releaseProceeded({ signaled: true });
    await expect(proceededPending).resolves.toEqual({ signaled: true });
    expect(emitSessionEvent).toHaveBeenCalledWith('sess_1', expect.objectContaining({
      type: 'connected_service_account_switch_deferral_completed',
      reason: 'completed_at_boundary',
      outcome: 'proceeded',
    }));

    // Subcase B: same-turn task_started after timeout followed by a skipped switch (no terminal yet) restores live turn state.
    emitSessionEvent.mockClear();
    let releaseSkipped!: (value: { signaled: boolean }) => void;
    const skippedPromise = new Promise<{ signaled: boolean }>((resolve) => {
      releaseSkipped = resolve;
    });
    queue.recordTurnLifecycleEvent({ sessionId: 'sess_1', fallbackTurnId: 'turn-fallback', event: 'prompt_or_steer' });
    const skippedPending = queue.requestSwitch({
      sessionId: 'sess_1',
      policy: 'defer_until_turn_boundary',
      source: 'automatic',
      target: target({ generation: 2 }),
      runSwitch: async () => await skippedPromise,
      resolveCompletionOutcome: (result) => (
        (result as { signaled?: boolean } | null | undefined)?.signaled === false ? 'skipped' : 'proceeded'
      ),
    });

    vi.advanceTimersByTime(1_000);
    expect(queue.recordTurnLifecycleEvent({ sessionId: 'sess_1', fallbackTurnId: 'turn-fallback', event: 'task_started' })).toBe(true);
    releaseSkipped({ signaled: false });
    await expect(skippedPending).resolves.toEqual({ signaled: false });
    expect(queue.getTurnLifecycleState('sess_1')).toEqual({
      inFlight: true,
      lastEvent: 'task_started',
      hasProviderActivityThisTurn: true,
      forcedSwitchInterruptedLiveTurn: false,
    });
    // Fallback correlation survived across the provisional boundary: ID-less terminal is rejected, matching fallback closes cleanly.
    expect(queue.recordTurnLifecycleEvent({ sessionId: 'sess_1', event: 'assistant_message_end' })).toBe(false);
    expect(queue.isTurnInFlight('sess_1')).toBe(true);
    expect(queue.recordTurnLifecycleEvent({ sessionId: 'sess_1', fallbackTurnId: 'turn-fallback', event: 'assistant_message_end' })).toBe(true);
    expect(queue.isTurnInFlight('sess_1')).toBe(false);

    // Subcase C: a distinct newer turn ID after timeout supersedes the provisional boundary and rejects stale terminals from the earlier turn.
    emitSessionEvent.mockClear();
    let releaseSuperseded!: (value: { signaled: boolean }) => void;
    const supersededPromise = new Promise<{ signaled: boolean }>((resolve) => {
      releaseSuperseded = resolve;
    });
    queue.recordTurnLifecycleEvent({ sessionId: 'sess_1', turnId: 'turn-older', event: 'prompt_or_steer' });
    const supersededPending = queue.requestSwitch({
      sessionId: 'sess_1',
      policy: 'defer_until_turn_boundary',
      source: 'automatic',
      target: target({ generation: 3 }),
      runSwitch: async () => await supersededPromise,
      resolveCompletionOutcome: (result) => (
        (result as { signaled?: boolean } | null | undefined)?.signaled === false ? 'skipped' : 'proceeded'
      ),
    });

    vi.advanceTimersByTime(1_000);
    expect(queue.recordTurnLifecycleEvent({ sessionId: 'sess_1', turnId: 'turn-newer', event: 'prompt_or_steer' })).toBe(true);
    expect(queue.isTurnInFlight('sess_1')).toBe(true);
    expect(queue.getActiveTurnId('sess_1')).toBe('turn-newer');
    expect(queue.recordTurnLifecycleEvent({ sessionId: 'sess_1', turnId: 'turn-older', event: 'assistant_message_end' })).toBe(false);
    expect(queue.isTurnInFlight('sess_1')).toBe(true);

    releaseSuperseded({ signaled: false });
    await expect(supersededPending).resolves.toEqual({ signaled: false });
    expect(queue.isTurnInFlight('sess_1')).toBe(true);
    expect(queue.getActiveTurnId('sess_1')).toBe('turn-newer');
  });

  it('advances turn lifecycle sequence on turn boundaries and new turns while preserving it across same-turn start and session_restarting', () => {
    const queue = createConnectedServiceSwitchDeferralQueue({
      timeoutMs: 60_000,
      disableDeferral: false,
    });

    expect(queue.getTurnLifecycleSequence('sess_1')).toBe(0);

    expect(queue.recordTurnLifecycleEvent({ sessionId: 'sess_1', turnId: 'turn-a', event: 'prompt_or_steer' })).toBe(true);
    const seqStartA = queue.getTurnLifecycleSequence('sess_1');
    expect(seqStartA).toBeGreaterThan(0);

    // Same-turn task_started does not create a superseding turn sequence.
    expect(queue.recordTurnLifecycleEvent({ sessionId: 'sess_1', turnId: 'turn-a', event: 'task_started' })).toBe(true);
    expect(queue.getTurnLifecycleSequence('sess_1')).toBe(seqStartA);

    // Accepted terminal advances the sequence.
    expect(queue.recordTurnLifecycleEvent({ sessionId: 'sess_1', turnId: 'turn-a', event: 'assistant_message_end' })).toBe(true);
    const seqEndA = queue.getTurnLifecycleSequence('sess_1');
    expect(seqEndA).toBeGreaterThan(seqStartA);

    // A restart at the clean boundary keeps the accepted sequence intact until a newer turn starts.
    queue.cancelSession('sess_1', 'session_restarting');
    expect(queue.getTurnLifecycleSequence('sess_1')).toBe(seqEndA);

    // Starting turn B advances the sequence so delayed turn-A recovery can see supersession.
    expect(queue.recordTurnLifecycleEvent({ sessionId: 'sess_1', turnId: 'turn-b', event: 'task_started' })).toBe(true);
    const seqStartB = queue.getTurnLifecycleSequence('sess_1');
    expect(seqStartB).toBeGreaterThan(seqEndA);

    // Rejected stale terminal does not advance the sequence.
    expect(queue.recordTurnLifecycleEvent({ sessionId: 'sess_1', turnId: 'turn-a', event: 'assistant_message_end' })).toBe(false);
    expect(queue.getTurnLifecycleSequence('sess_1')).toBe(seqStartB);

    // Session termination resets tracked sequence state.
    queue.cancelSession('sess_1', 'session_terminated');
    expect(queue.getTurnLifecycleSequence('sess_1')).toBe(0);
  });

  it('protects deferral during Pending admission against delayed earlier terminals until the new turn completes', async () => {
    const runSwitch = vi.fn(async () => {});
    const queue = createConnectedServiceSwitchDeferralQueue({
      timeoutMs: 60_000,
      disableDeferral: false,
    });

    queue.recordTurnLifecycleEvent({ sessionId: 'sess_1', turnId: 'turn-0', event: 'prompt_or_steer' });
    queue.recordTurnLifecycleEvent({ sessionId: 'sess_1', turnId: 'turn-0', event: 'assistant_message_end' });
    queue.recordTurnLifecycleEvent({ sessionId: 'sess_1', turnId: 'turn-A', event: 'prompt_or_steer' });

    const pending = queue.requestSwitch({
      sessionId: 'sess_1',
      policy: 'defer_until_turn_boundary',
      source: 'automatic',
      target: target(),
      deferralTimeoutMs: null,
      runSwitch,
    });

    // Pending materializes the next prompt while the runner already ended Turn A locally.
    queue.recordTurnLifecycleEvent({
      sessionId: 'sess_1',
      event: 'prompt_or_steer',
      isPendingAdmissionSample: true,
      pendingAdmissionStart: true,
    });

    // Delayed earlier Turn A, Turn 0, fallback, and ID-less terminals must all be rejected.
    expect(queue.recordTurnLifecycleEvent({ sessionId: 'sess_1', turnId: 'turn-A', event: 'assistant_message_end' })).toBe(false);
    expect(queue.recordTurnLifecycleEvent({ sessionId: 'sess_1', turnId: 'turn-0', event: 'assistant_message_end' })).toBe(false);
    expect(queue.recordTurnLifecycleEvent({ sessionId: 'sess_1', fallbackTurnId: 'turn-A', event: 'assistant_message_end' })).toBe(false);
    expect(queue.recordTurnLifecycleEvent({ sessionId: 'sess_1', event: 'assistant_message_end' })).toBe(false);
    expect(runSwitch).not.toHaveBeenCalled();

    // New Turn B starts and later completes -> releases the deferred restart once.
    queue.recordTurnLifecycleEvent({ sessionId: 'sess_1', turnId: 'turn-B', event: 'prompt_or_steer' });
    expect(queue.recordTurnLifecycleEvent({ sessionId: 'sess_1', turnId: 'turn-A', event: 'assistant_message_end' })).toBe(false);
    expect(queue.recordTurnLifecycleEvent({ sessionId: 'sess_1', turnId: 'turn-B', event: 'assistant_message_end' })).toBe(true);
    await pending;

    expect(runSwitch).toHaveBeenCalledTimes(1);
  });

  it('releases deferred restarts when a Pending admission is cancelled or never starts without claiming a live-turn interruption', async () => {
    const emitSessionEvent = vi.fn();
    const runCancelled = vi.fn(async () => {});
    const runExpired = vi.fn(async () => {});
    const queue = createConnectedServiceSwitchDeferralQueue({
      timeoutMs: 60_000,
      pendingAdmissionTimeoutMs: 5_000,
      disableDeferral: false,
      emitSessionEvent,
    });

    // Case 1: explicit Pending admission cancellation releases immediately (even with deferralTimeoutMs: null).
    queue.recordTurnLifecycleEvent({ sessionId: 'sess_cancel', turnId: 'turn-A', event: 'prompt_or_steer' });
    const pendingCancel = queue.requestSwitch({
      sessionId: 'sess_cancel',
      policy: 'defer_until_turn_boundary',
      source: 'automatic',
      target: target(),
      deferralTimeoutMs: null,
      runSwitch: runCancelled,
    });
    queue.recordTurnLifecycleEvent({
      sessionId: 'sess_cancel',
      event: 'prompt_or_steer',
      isPendingAdmissionSample: true,
      pendingAdmissionStart: true,
    });
    expect(queue.recordTurnLifecycleEvent({ sessionId: 'sess_cancel', turnId: 'turn-A', event: 'assistant_message_end' })).toBe(false);
    expect(queue.recordTurnLifecycleEvent({
      sessionId: 'sess_cancel',
      event: 'turn_cancelled',
      isPendingAdmissionSample: true,
      pendingAdmissionCancel: true,
    })).toBe(true);
    await pendingCancel;
    expect(runCancelled).toHaveBeenCalledTimes(1);
    expect(queue.getTurnLifecycleState('sess_cancel').forcedSwitchInterruptedLiveTurn).toBe(false);

    // Late Pending cancellation must never cancel a real turn that already started.
    queue.recordTurnLifecycleEvent({ sessionId: 'sess_cancel', turnId: 'turn-C', event: 'prompt_or_steer' });
    expect(queue.recordTurnLifecycleEvent({
      sessionId: 'sess_cancel',
      event: 'turn_cancelled',
      isPendingAdmissionSample: true,
      pendingAdmissionCancel: true,
    })).toBe(false);
    expect(queue.isTurnInFlight('sess_cancel')).toBe(true);

    // Case 2: Pending admission that never starts (e.g. older runner) expires at pendingAdmissionTimeoutMs.
    queue.recordTurnLifecycleEvent({ sessionId: 'sess_expire', turnId: 'turn-A', event: 'prompt_or_steer' });
    const pendingExpire = queue.requestSwitch({
      sessionId: 'sess_expire',
      policy: 'defer_until_turn_boundary',
      source: 'automatic',
      target: target(),
      deferralTimeoutMs: null,
      runSwitch: runExpired,
    });
    queue.recordTurnLifecycleEvent({
      sessionId: 'sess_expire',
      event: 'prompt_or_steer',
      isPendingAdmissionSample: true,
      pendingAdmissionStart: true,
    });
    vi.advanceTimersByTime(4_999);
    expect(runExpired).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    await pendingExpire;
    expect(runExpired).toHaveBeenCalledTimes(1);
    expect(queue.isTurnInFlight('sess_expire')).toBe(false);
    expect(queue.getTurnLifecycleState('sess_expire').forcedSwitchInterruptedLiveTurn).toBe(false);

    // Case 3: Pending steer reporting a newer active turn adopts it so Turn A is rejected and Turn B releases once.
    const runSteer = vi.fn(async () => {});
    queue.recordTurnLifecycleEvent({ sessionId: 'sess_steer', turnId: 'turn-A', event: 'prompt_or_steer' });
    const pendingSteer = queue.requestSwitch({
      sessionId: 'sess_steer',
      policy: 'defer_until_turn_boundary',
      source: 'automatic',
      target: target(),
      deferralTimeoutMs: null,
      runSwitch: runSteer,
    });
    queue.recordTurnLifecycleEvent({
      sessionId: 'sess_steer',
      event: 'prompt_or_steer',
      isPendingAdmissionSample: true,
      sampledActiveTurnId: 'turn-B',
    });
    expect(queue.recordTurnLifecycleEvent({ sessionId: 'sess_steer', turnId: 'turn-A', event: 'assistant_message_end' })).toBe(false);
    expect(queue.recordTurnLifecycleEvent({ sessionId: 'sess_steer', event: 'assistant_message_end' })).toBe(false);
    expect(runSteer).not.toHaveBeenCalled();
    expect(queue.recordTurnLifecycleEvent({ sessionId: 'sess_steer', turnId: 'turn-B', event: 'assistant_message_end' })).toBe(true);
    await pendingSteer;
    expect(runSteer).toHaveBeenCalledTimes(1);
  });

  it('supersedes a provisional forced boundary on Pending admission and restores Pending admission if a forced switch skips', async () => {
    const emitSessionEvent = vi.fn();
    let releaseSuperseded!: (value: { signaled: boolean }) => void;
    const supersededPromise = new Promise<{ signaled: boolean }>((resolve) => {
      releaseSuperseded = resolve;
    });
    const queue = createConnectedServiceSwitchDeferralQueue({
      timeoutMs: 1_000,
      pendingAdmissionTimeoutMs: 5_000,
      disableDeferral: false,
      emitSessionEvent,
    });

    // Subcase A: Turn A times out provisionally, then Pending admission arrives -> supersedes provisional boundary and rejects Turn A terminal.
    queue.recordTurnLifecycleEvent({ sessionId: 'sess_prov', turnId: 'turn-A', event: 'prompt_or_steer' });
    const supersededPending = queue.requestSwitch({
      sessionId: 'sess_prov',
      policy: 'defer_until_turn_boundary',
      source: 'automatic',
      target: target({ generation: 1 }),
      runSwitch: async () => await supersededPromise,
      resolveCompletionOutcome: (result) => (
        (result as { signaled?: boolean } | null | undefined)?.signaled === false ? 'skipped' : 'proceeded'
      ),
    });

    vi.advanceTimersByTime(1_000);
    expect(queue.getTurnLifecycleState('sess_prov')).toMatchObject({
      inFlight: false,
      forcedSwitchInterruptedLiveTurn: true,
    });

    queue.recordTurnLifecycleEvent({
      sessionId: 'sess_prov',
      event: 'prompt_or_steer',
      isPendingAdmissionSample: true,
      pendingAdmissionStart: true,
    });
    expect(queue.isTurnInFlight('sess_prov')).toBe(true);
    expect(queue.getTurnLifecycleState('sess_prov').forcedSwitchInterruptedLiveTurn).toBe(false);
    expect(queue.recordTurnLifecycleEvent({ sessionId: 'sess_prov', turnId: 'turn-A', event: 'assistant_message_end' })).toBe(false);

    releaseSuperseded({ signaled: false });
    await expect(supersededPending).resolves.toEqual({ signaled: false });
    expect(queue.isTurnInFlight('sess_prov')).toBe(true);
    expect(queue.getTurnLifecycleState('sess_prov').forcedSwitchInterruptedLiveTurn).toBe(false);

    // Subcase B: Forced wait timeout during Pending admission does not claim live-turn interruption, and restores Pending admission on skip.
    let releaseSkipped!: (value: { signaled: boolean }) => void;
    const skippedPromise = new Promise<{ signaled: boolean }>((resolve) => {
      releaseSkipped = resolve;
    });
    const skippedPending = queue.requestSwitch({
      sessionId: 'sess_prov',
      policy: 'defer_until_turn_boundary',
      source: 'manual',
      target: target({ generation: 2 }),
      deferralTimeoutMs: 1_000,
      runSwitch: async () => await skippedPromise,
      resolveCompletionOutcome: (result) => (
        (result as { signaled?: boolean } | null | undefined)?.signaled === false ? 'skipped' : 'proceeded'
      ),
    });

    vi.advanceTimersByTime(1_000);
    expect(queue.getTurnLifecycleState('sess_prov')).toMatchObject({
      inFlight: false,
      forcedSwitchInterruptedLiveTurn: false,
    });

    releaseSkipped({ signaled: false });
    await expect(skippedPending).resolves.toEqual({ signaled: false });
    expect(queue.isTurnInFlight('sess_prov')).toBe(true);
    expect(queue.recordTurnLifecycleEvent({ sessionId: 'sess_prov', turnId: 'turn-A', event: 'assistant_message_end' })).toBe(false);
    expect(queue.recordTurnLifecycleEvent({
      sessionId: 'sess_prov',
      event: 'turn_cancelled',
      isPendingAdmissionSample: true,
      pendingAdmissionCancel: true,
    })).toBe(true);
    expect(queue.isTurnInFlight('sess_prov')).toBe(false);
  });
});
