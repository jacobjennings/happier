import { describe, expect, it, vi } from 'vitest';

import type { TrackedSession } from '../types';
import {
  createConnectedServiceSwitchDeferralQueue,
  type ConnectedServiceSwitchTarget,
} from './sessionAuthSwitch/connectedServiceSwitchDeferralQueue';
import { applyDaemonConnectedServiceTurnLifecycle } from './applyDaemonConnectedServiceTurnLifecycle';

function createTrackedSession(overrides: Partial<TrackedSession> = {}): TrackedSession {
  return {
    pid: 41,
    sessionRunnerPid: 42,
    startedBy: 'daemon',
    happySessionId: 'sess-1',
    ...overrides,
  };
}

function createTarget(overrides: Partial<ConnectedServiceSwitchTarget> = {}): ConnectedServiceSwitchTarget {
  return {
    serviceId: 'antigravity',
    profileId: 'default',
    groupId: 'main',
    generation: 2,
    ...overrides,
  };
}

describe('applyDaemonConnectedServiceTurnLifecycle', () => {
  it('keeps a background restart deferred on turn B when stale turn A completion or cancellation arrives, and releases once on turn B completion', async () => {
    const tracked = createTrackedSession();
    const emitSessionEvent = vi.fn();
    const runSwitch = vi.fn(async () => 'restarted');
    const updateSessionMarkerActiveTurn = vi.fn(async () => true);
    const queue = createConnectedServiceSwitchDeferralQueue({
      timeoutMs: 60_000,
      disableDeferral: false,
      emitSessionEvent,
    });

    await expect(applyDaemonConnectedServiceTurnLifecycle({
      trackedSessions: [tracked],
      turnDeferralQueue: queue,
      sessionId: 'sess-1',
      event: 'prompt_or_steer',
      turnId: 'turn-A',
      updateSessionMarkerActiveTurn,
    })).resolves.toEqual({
      trackedTurnResult: { status: 'recorded', activeTurnId: 'turn-A' },
      deferralAccepted: true,
    });

    await expect(applyDaemonConnectedServiceTurnLifecycle({
      trackedSessions: [tracked],
      turnDeferralQueue: queue,
      sessionId: 'sess-1',
      event: 'task_started',
      turnId: 'turn-B',
      updateSessionMarkerActiveTurn,
    })).resolves.toEqual({
      trackedTurnResult: { status: 'recorded', activeTurnId: 'turn-B' },
      deferralAccepted: true,
    });

    const deferredRestart = queue.requestSwitch({
      sessionId: 'sess-1',
      policy: 'defer_until_turn_boundary',
      source: 'automatic',
      target: createTarget(),
      deferralTimeoutMs: null,
      runSwitch,
    });

    await expect(applyDaemonConnectedServiceTurnLifecycle({
      trackedSessions: [tracked],
      turnDeferralQueue: queue,
      sessionId: 'sess-1',
      event: 'assistant_message_end',
      turnId: 'turn-A',
      updateSessionMarkerActiveTurn,
    })).resolves.toEqual({
      trackedTurnResult: { status: 'ignored_turn_mismatch', activeTurnId: 'turn-B' },
      deferralAccepted: false,
    });

    await expect(applyDaemonConnectedServiceTurnLifecycle({
      trackedSessions: [tracked],
      turnDeferralQueue: queue,
      sessionId: 'sess-1',
      event: 'turn_cancelled',
      turnId: 'turn-A',
      updateSessionMarkerActiveTurn,
    })).resolves.toEqual({
      trackedTurnResult: { status: 'ignored_turn_mismatch', activeTurnId: 'turn-B' },
      deferralAccepted: false,
    });

    expect(runSwitch).not.toHaveBeenCalled();
    expect(tracked.activeTurnId).toBe('turn-B');
    expect(queue.isTurnInFlight('sess-1')).toBe(true);
    expect(queue.getTurnLifecycleState('sess-1').lastEvent).toBe('task_started');

    await expect(applyDaemonConnectedServiceTurnLifecycle({
      trackedSessions: [tracked],
      turnDeferralQueue: queue,
      sessionId: 'sess-1',
      event: 'assistant_message_end',
      turnId: 'turn-B',
      updateSessionMarkerActiveTurn,
    })).resolves.toEqual({
      trackedTurnResult: { status: 'recorded', activeTurnId: null },
      deferralAccepted: true,
    });

    await expect(deferredRestart).resolves.toBe('restarted');
    expect(runSwitch).toHaveBeenCalledTimes(1);
    expect(tracked.activeTurnId).toBeUndefined();
    expect(queue.isTurnInFlight('sess-1')).toBe(false);

    // Duplicate terminal delivery for turn B is ignored and never re-triggers.
    await expect(applyDaemonConnectedServiceTurnLifecycle({
      trackedSessions: [tracked],
      turnDeferralQueue: queue,
      sessionId: 'sess-1',
      event: 'assistant_message_end',
      turnId: 'turn-B',
      updateSessionMarkerActiveTurn,
    })).resolves.toEqual({
      trackedTurnResult: { status: 'ignored_turn_mismatch', activeTurnId: null },
      deferralAccepted: false,
    });
    expect(runSwitch).toHaveBeenCalledTimes(1);
  });

  it('supports runners that omit turnId on both start and end', async () => {
    const tracked = createTrackedSession();
    const runSwitch = vi.fn(async () => 'restarted');
    const updateSessionMarkerActiveTurn = vi.fn(async () => true);
    const queue = createConnectedServiceSwitchDeferralQueue({
      timeoutMs: 60_000,
      disableDeferral: false,
    });

    await expect(applyDaemonConnectedServiceTurnLifecycle({
      trackedSessions: [tracked],
      turnDeferralQueue: queue,
      sessionId: 'sess-1',
      event: 'prompt_or_steer',
      updateSessionMarkerActiveTurn,
    })).resolves.toEqual({
      trackedTurnResult: { status: 'ignored_missing_exact_turn', activeTurnId: null },
      deferralAccepted: true,
    });

    const deferredRestart = queue.requestSwitch({
      sessionId: 'sess-1',
      policy: 'defer_until_turn_boundary',
      source: 'automatic',
      target: createTarget(),
      deferralTimeoutMs: null,
      runSwitch,
    });
    expect(runSwitch).not.toHaveBeenCalled();

    await expect(applyDaemonConnectedServiceTurnLifecycle({
      trackedSessions: [tracked],
      turnDeferralQueue: queue,
      sessionId: 'sess-1',
      event: 'assistant_message_end',
      updateSessionMarkerActiveTurn,
    })).resolves.toEqual({
      trackedTurnResult: { status: 'ignored_missing_exact_turn', activeTurnId: null },
      deferralAccepted: true,
    });

    await expect(deferredRestart).resolves.toBe('restarted');
    expect(runSwitch).toHaveBeenCalledTimes(1);
    expect(updateSessionMarkerActiveTurn).not.toHaveBeenCalled();
  });

  it('preserves turn B across pending-queue untyped prompt/steer events and supports terminal write-failure omission', async () => {
    const tracked = createTrackedSession();
    const runSwitch = vi.fn(async () => 'restarted');
    const updateSessionMarkerActiveTurn = vi.fn(async () => true);
    const queue = createConnectedServiceSwitchDeferralQueue({
      timeoutMs: 60_000,
      disableDeferral: false,
    });

    // Pending-queue materialization emits prompt_or_steer without turnId before task_started binds turn-B.
    await applyDaemonConnectedServiceTurnLifecycle({
      trackedSessions: [tracked],
      turnDeferralQueue: queue,
      sessionId: 'sess-1',
      event: 'prompt_or_steer',
      updateSessionMarkerActiveTurn,
    });
    await applyDaemonConnectedServiceTurnLifecycle({
      trackedSessions: [tracked],
      turnDeferralQueue: queue,
      sessionId: 'sess-1',
      event: 'task_started',
      turnId: 'turn-B',
      updateSessionMarkerActiveTurn,
    });
    // A subsequent untyped steer during turn B must not erase turn B identity.
    await applyDaemonConnectedServiceTurnLifecycle({
      trackedSessions: [tracked],
      turnDeferralQueue: queue,
      sessionId: 'sess-1',
      event: 'prompt_or_steer',
      updateSessionMarkerActiveTurn,
    });

    const deferredRestart = queue.requestSwitch({
      sessionId: 'sess-1',
      policy: 'defer_until_turn_boundary',
      source: 'automatic',
      target: createTarget(),
      deferralTimeoutMs: null,
      runSwitch,
    });

    await expect(applyDaemonConnectedServiceTurnLifecycle({
      trackedSessions: [tracked],
      turnDeferralQueue: queue,
      sessionId: 'sess-1',
      event: 'turn_cancelled',
      turnId: 'turn-A',
      updateSessionMarkerActiveTurn,
    })).resolves.toEqual({
      trackedTurnResult: { status: 'ignored_turn_mismatch', activeTurnId: 'turn-B' },
      deferralAccepted: false,
    });
    expect(runSwitch).not.toHaveBeenCalled();

    // Terminal server-write failure fallback emits assistant_message_end without turnId.
    await expect(applyDaemonConnectedServiceTurnLifecycle({
      trackedSessions: [tracked],
      turnDeferralQueue: queue,
      sessionId: 'sess-1',
      event: 'assistant_message_end',
      updateSessionMarkerActiveTurn,
    })).resolves.toEqual({
      trackedTurnResult: { status: 'ignored_missing_exact_turn', activeTurnId: 'turn-B' },
      deferralAccepted: true,
    });
    await expect(deferredRestart).resolves.toBe('restarted');
    expect(runSwitch).toHaveBeenCalledTimes(1);
    expect(queue.isTurnInFlight('sess-1')).toBe(false);
  });

  it('protects turn B and releases once when marker persistence returns false on turn B start', async () => {
    const tracked = createTrackedSession({ activeTurnId: 'turn-A' });
    const runSwitch = vi.fn(async () => 'restarted');
    let allowMarkerUpdate = false;
    const updateSessionMarkerActiveTurn = vi.fn(async () => allowMarkerUpdate);
    const queue = createConnectedServiceSwitchDeferralQueue({
      timeoutMs: 60_000,
      disableDeferral: false,
    });

    await expect(applyDaemonConnectedServiceTurnLifecycle({
      trackedSessions: [tracked],
      turnDeferralQueue: queue,
      sessionId: 'sess-1',
      event: 'prompt_or_steer',
      turnId: 'turn-B',
      updateSessionMarkerActiveTurn,
    })).resolves.toEqual({
      trackedTurnResult: { status: 'ignored_marker_not_updated', activeTurnId: 'turn-A' },
      deferralAccepted: true,
    });
    expect(tracked.activeTurnId).toBe('turn-A');
    expect(queue.isTurnInFlight('sess-1')).toBe(true);

    const deferredRestart = queue.requestSwitch({
      sessionId: 'sess-1',
      policy: 'defer_until_turn_boundary',
      source: 'automatic',
      target: createTarget(),
      deferralTimeoutMs: null,
      runSwitch,
    });

    // Even if marker persistence recovers before stale turn A arrives and clears stale marker state,
    // the in-memory deferral queue still tracks turn-B and keeps the restart deferred.
    allowMarkerUpdate = true;
    const staleTurnAResult = await applyDaemonConnectedServiceTurnLifecycle({
      trackedSessions: [tracked],
      turnDeferralQueue: queue,
      sessionId: 'sess-1',
      event: 'assistant_message_end',
      turnId: 'turn-A',
      updateSessionMarkerActiveTurn,
    });
    expect(staleTurnAResult.deferralAccepted).toBe(false);
    expect(runSwitch).not.toHaveBeenCalled();
    expect(queue.isTurnInFlight('sess-1')).toBe(true);

    // Turn B completion still releases the deferred restart once even though tracked.activeTurnId
    // was never persisted as turn-B.
    await expect(applyDaemonConnectedServiceTurnLifecycle({
      trackedSessions: [tracked],
      turnDeferralQueue: queue,
      sessionId: 'sess-1',
      event: 'assistant_message_end',
      turnId: 'turn-B',
      updateSessionMarkerActiveTurn,
    })).resolves.toEqual({
      trackedTurnResult: { status: 'ignored_turn_mismatch', activeTurnId: null },
      deferralAccepted: true,
    });
    await expect(deferredRestart).resolves.toBe('restarted');
    expect(runSwitch).toHaveBeenCalledTimes(1);
    expect(queue.isTurnInFlight('sess-1')).toBe(false);
  });

  it('keeps turn B protected after marker write throws on start and releases without wedging when marker write throws or returns false on end', async () => {
    const tracked = createTrackedSession();
    const runFirstSwitch = vi.fn(async () => 'restarted-1');
    const queue = createConnectedServiceSwitchDeferralQueue({
      timeoutMs: 60_000,
      disableDeferral: false,
    });

    await expect(applyDaemonConnectedServiceTurnLifecycle({
      trackedSessions: [tracked],
      turnDeferralQueue: queue,
      sessionId: 'sess-1',
      event: 'task_started',
      turnId: 'turn-B',
      updateSessionMarkerActiveTurn: async () => {
        throw new Error('marker write failed on start');
      },
    })).rejects.toThrow('marker write failed on start');

    const firstDeferred = queue.requestSwitch({
      sessionId: 'sess-1',
      policy: 'defer_until_turn_boundary',
      source: 'automatic',
      target: createTarget({ generation: 2 }),
      deferralTimeoutMs: null,
      runSwitch: runFirstSwitch,
    });

    await expect(applyDaemonConnectedServiceTurnLifecycle({
      trackedSessions: [tracked],
      turnDeferralQueue: queue,
      sessionId: 'sess-1',
      event: 'turn_cancelled',
      turnId: 'turn-A',
      updateSessionMarkerActiveTurn: async () => true,
    })).resolves.toEqual({
      trackedTurnResult: { status: 'ignored_turn_mismatch', activeTurnId: null },
      deferralAccepted: false,
    });
    expect(runFirstSwitch).not.toHaveBeenCalled();

    await expect(applyDaemonConnectedServiceTurnLifecycle({
      trackedSessions: [tracked],
      turnDeferralQueue: queue,
      sessionId: 'sess-1',
      event: 'assistant_message_end',
      turnId: 'turn-B',
      updateSessionMarkerActiveTurn: async () => true,
    })).resolves.toEqual({
      trackedTurnResult: { status: 'ignored_turn_mismatch', activeTurnId: null },
      deferralAccepted: true,
    });
    await expect(firstDeferred).resolves.toBe('restarted-1');
    expect(runFirstSwitch).toHaveBeenCalledTimes(1);

    // Now persist turn C cleanly, then fail marker persistence on turn C end (both throw and false).
    await applyDaemonConnectedServiceTurnLifecycle({
      trackedSessions: [tracked],
      turnDeferralQueue: queue,
      sessionId: 'sess-1',
      event: 'task_started',
      turnId: 'turn-C',
      updateSessionMarkerActiveTurn: async () => true,
    });
    const runSecondSwitch = vi.fn(async () => 'restarted-2');
    const secondDeferred = queue.requestSwitch({
      sessionId: 'sess-1',
      policy: 'defer_until_turn_boundary',
      source: 'automatic',
      target: createTarget({ generation: 3 }),
      deferralTimeoutMs: null,
      runSwitch: runSecondSwitch,
    });

    await expect(applyDaemonConnectedServiceTurnLifecycle({
      trackedSessions: [tracked],
      turnDeferralQueue: queue,
      sessionId: 'sess-1',
      event: 'assistant_message_end',
      turnId: 'turn-C',
      updateSessionMarkerActiveTurn: async () => {
        throw new Error('marker write failed on end');
      },
    })).rejects.toThrow('marker write failed on end');
    await expect(secondDeferred).resolves.toBe('restarted-2');
    expect(runSecondSwitch).toHaveBeenCalledTimes(1);
    expect(queue.isTurnInFlight('sess-1')).toBe(false);

    // And returning false on turn D end also settles deferral without wedging.
    await applyDaemonConnectedServiceTurnLifecycle({
      trackedSessions: [tracked],
      turnDeferralQueue: queue,
      sessionId: 'sess-1',
      event: 'task_started',
      turnId: 'turn-D',
      updateSessionMarkerActiveTurn: async () => true,
    });
    const runThirdSwitch = vi.fn(async () => 'restarted-3');
    const thirdDeferred = queue.requestSwitch({
      sessionId: 'sess-1',
      policy: 'defer_until_turn_boundary',
      source: 'automatic',
      target: createTarget({ generation: 4 }),
      deferralTimeoutMs: null,
      runSwitch: runThirdSwitch,
    });

    await expect(applyDaemonConnectedServiceTurnLifecycle({
      trackedSessions: [tracked],
      turnDeferralQueue: queue,
      sessionId: 'sess-1',
      event: 'turn_cancelled',
      turnId: 'turn-D',
      updateSessionMarkerActiveTurn: async () => false,
    })).resolves.toEqual({
      trackedTurnResult: { status: 'ignored_marker_not_updated', activeTurnId: 'turn-D' },
      deferralAccepted: true,
    });
    await expect(thirdDeferred).resolves.toBe('restarted-3');
    expect(runThirdSwitch).toHaveBeenCalledTimes(1);
    expect(queue.isTurnInFlight('sess-1')).toBe(false);
  });

  it('rejects a stale turn A event against a reattached tracked turn B even before queue saw turn B start', async () => {
    const tracked = createTrackedSession({ activeTurnId: 'turn-B' });
    const runSwitch = vi.fn(async () => 'restarted');
    const updateSessionMarkerActiveTurn = vi.fn(async () => true);
    const queue = createConnectedServiceSwitchDeferralQueue({
      timeoutMs: 60_000,
      disableDeferral: false,
    });

    // An untyped steer marks the fresh queue in-flight without overwriting tracked.activeTurnId.
    await applyDaemonConnectedServiceTurnLifecycle({
      trackedSessions: [tracked],
      turnDeferralQueue: queue,
      sessionId: 'sess-1',
      event: 'prompt_or_steer',
      updateSessionMarkerActiveTurn,
    });

    const deferredRestart = queue.requestSwitch({
      sessionId: 'sess-1',
      policy: 'defer_until_turn_boundary',
      source: 'automatic',
      target: createTarget(),
      deferralTimeoutMs: null,
      runSwitch,
    });

    await expect(applyDaemonConnectedServiceTurnLifecycle({
      trackedSessions: [tracked],
      turnDeferralQueue: queue,
      sessionId: 'sess-1',
      event: 'assistant_message_end',
      turnId: 'turn-A',
      updateSessionMarkerActiveTurn,
    })).resolves.toEqual({
      trackedTurnResult: { status: 'ignored_turn_mismatch', activeTurnId: 'turn-B' },
      deferralAccepted: false,
    });
    expect(runSwitch).not.toHaveBeenCalled();
    expect(queue.isTurnInFlight('sess-1')).toBe(true);

    await expect(applyDaemonConnectedServiceTurnLifecycle({
      trackedSessions: [tracked],
      turnDeferralQueue: queue,
      sessionId: 'sess-1',
      event: 'assistant_message_end',
      turnId: 'turn-B',
      updateSessionMarkerActiveTurn,
    })).resolves.toEqual({
      trackedTurnResult: { status: 'recorded', activeTurnId: null },
      deferralAccepted: true,
    });
    await expect(deferredRestart).resolves.toBe('restarted');
    expect(runSwitch).toHaveBeenCalledTimes(1);
  });
});
