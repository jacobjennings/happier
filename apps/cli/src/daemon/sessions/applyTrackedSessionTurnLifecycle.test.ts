import { describe, expect, it, vi } from 'vitest';

import type { TrackedSession } from '../types';
import {
  applyTrackedRunnerAgentDaemonServiceAdmission,
  applyTrackedSessionTurnLifecycle,
} from './applyTrackedSessionTurnLifecycle';

function tracked(overrides: Partial<TrackedSession> = {}): TrackedSession {
  return {
    pid: 41,
    sessionRunnerPid: 42,
    startedBy: 'daemon',
    happySessionId: 'session-1',
    ...overrides,
  };
}

describe('applyTrackedSessionTurnLifecycle', () => {
  it.each(['completed', 'waiting'] as const)('reconciles an exact reattached %s turn so retained marker custody does not keep the runner busy', async latestTurnStatus => {
    const current = tracked({
      reattachedInterruptedTurnId: 'settled-turn',
      agentRuntimeDaemonServiceAdmittedTurnId: 'settled-turn',
      agentRuntimeDaemonServiceAdmittedInputId: 'settled-input',
    });
    const updateSessionMarkerActiveTurn = vi.fn(async () => true);
    await expect(applyTrackedSessionTurnLifecycle({
      trackedSessions: [current], sessionId: 'session-1', event: 'reconcile_reattached',
      readReattachedTurnSnapshot: async () => ({ id: 'session-1', latestTurnId: 'settled-turn', latestTurnStatus }),
      updateSessionMarkerActiveTurn,
    })).resolves.toEqual({ status: 'recorded', activeTurnId: null });
    expect(current.reattachedInterruptedTurnId).toBeUndefined();
    expect(current.agentRuntimeDaemonServiceAdmittedTurnId).toBeUndefined();
    expect(updateSessionMarkerActiveTurn).toHaveBeenCalledWith({
      pid: 42, sessionId: 'session-1', activeTurnId: null, expectedActiveTurnId: 'settled-turn',
    });
  });

  it.each([
    { id: 'session-1', latestTurnId: 'settled-turn', latestTurnStatus: 'in_progress' },
    { id: 'session-1', latestTurnId: 'other-turn', latestTurnStatus: 'completed' },
    { id: 'other-session', latestTurnId: 'settled-turn', latestTurnStatus: 'completed' },
    null,
  ] as const)('retains the reattached witness without an exact terminal snapshot (%j)', async snapshot => {
    const current = tracked({ reattachedInterruptedTurnId: 'settled-turn' });
    const updateSessionMarkerActiveTurn = vi.fn(async () => true);
    await applyTrackedSessionTurnLifecycle({
      trackedSessions: [current], sessionId: 'session-1', event: 'reconcile_reattached',
      readReattachedTurnSnapshot: async () => snapshot, updateSessionMarkerActiveTurn,
    });
    expect(current.reattachedInterruptedTurnId).toBe('settled-turn');
    expect(updateSessionMarkerActiveTurn).not.toHaveBeenCalled();
  });

  it('does not clear a fresh turn that arrives during recovered terminal observation', async () => {
    const current = tracked({ reattachedInterruptedTurnId: 'settled-turn' });
    const updateSessionMarkerActiveTurn = vi.fn(async () => true);
    await applyTrackedSessionTurnLifecycle({
      trackedSessions: [current], sessionId: 'session-1', event: 'reconcile_reattached',
      readReattachedTurnSnapshot: async () => {
        current.activeTurnId = 'fresh-turn';
        return { id: 'session-1', latestTurnId: 'settled-turn', latestTurnStatus: 'completed' };
      }, updateSessionMarkerActiveTurn,
    });
    expect(current.activeTurnId).toBe('fresh-turn');
    expect(updateSessionMarkerActiveTurn).not.toHaveBeenCalled();
  });
  it('records one exact open turn and clears it only for the matching terminal event', async () => {
    const current = tracked();
    const updateSessionMarkerActiveTurn = vi.fn(async () => true);

    await expect(applyTrackedSessionTurnLifecycle({
      trackedSessions: [current],
      sessionId: 'session-1',
      event: 'task_started',
      turnId: 'session-turn:exact-1',
      updateSessionMarkerActiveTurn,
    })).resolves.toEqual({ status: 'recorded', activeTurnId: 'session-turn:exact-1' });
    expect(current.activeTurnId).toBe('session-turn:exact-1');
    expect(updateSessionMarkerActiveTurn).toHaveBeenLastCalledWith({
      pid: 42,
      sessionId: 'session-1',
      activeTurnId: 'session-turn:exact-1',
    });

    await expect(applyTrackedSessionTurnLifecycle({
      trackedSessions: [current],
      sessionId: 'session-1',
      event: 'assistant_message_end',
      turnId: 'session-turn:other',
      updateSessionMarkerActiveTurn,
    })).resolves.toEqual({ status: 'ignored_turn_mismatch', activeTurnId: 'session-turn:exact-1' });
    expect(current.activeTurnId).toBe('session-turn:exact-1');

    await expect(applyTrackedSessionTurnLifecycle({
      trackedSessions: [current],
      sessionId: 'session-1',
      event: 'assistant_message_end',
      turnId: 'session-turn:exact-1',
      updateSessionMarkerActiveTurn,
    })).resolves.toEqual({ status: 'recorded', activeTurnId: null });
    expect(current.activeTurnId).toBeUndefined();
  });

  it('settles only the exact turn retained across daemon reattachment', async () => {
    const current = tracked({
      reattachedInterruptedTurnId: 'session-turn:reattached',
    });
    const updateSessionMarkerActiveTurn = vi.fn(async () => true);

    await expect(applyTrackedSessionTurnLifecycle({
      trackedSessions: [current],
      sessionId: 'session-1',
      event: 'assistant_message_end',
      turnId: 'session-turn:other',
      updateSessionMarkerActiveTurn,
    })).resolves.toEqual({
      status: 'ignored_turn_mismatch',
      activeTurnId: null,
    });
    expect(current.reattachedInterruptedTurnId)
      .toBe('session-turn:reattached');

    await expect(applyTrackedSessionTurnLifecycle({
      trackedSessions: [current],
      sessionId: 'session-1',
      event: 'assistant_message_end',
      turnId: 'session-turn:reattached',
      updateSessionMarkerActiveTurn,
    })).resolves.toEqual({
      status: 'recorded',
      activeTurnId: null,
    });
    expect(current.reattachedInterruptedTurnId).toBeUndefined();
    expect(updateSessionMarkerActiveTurn).toHaveBeenCalledOnce();
  });

  it('reconciles an exact runner-local prompt witness before source-cutover admission', async () => {
    const current = tracked({
      reattachedInterruptedTurnId: 'session-turn:reattached',
      agentRuntimeDaemonServiceAdmittedTurnId:
        'session-turn:reattached',
      agentRuntimeDaemonServiceAdmittedInputId: 'input:reattached',
      agentRuntimeDaemonServiceAdmittedUserMessageSeq: 7,
      agentRuntimeDaemonServiceAdmittedUserMessageSeqs: [7],
    });
    const updateSessionMarkerActiveTurn = vi.fn(async () => true);

    await expect(applyTrackedSessionTurnLifecycle({
      trackedSessions: [current],
      sessionId: 'session-1',
      event: 'prompt_or_steer',
      activeTurnIdWitness: 'session-turn:other',
      updateSessionMarkerActiveTurn,
    })).resolves.toEqual({
      status: 'ignored_turn_mismatch',
      activeTurnId: null,
    });
    expect(current.reattachedInterruptedTurnId)
      .toBe('session-turn:reattached');

    await expect(applyTrackedSessionTurnLifecycle({
      trackedSessions: [current],
      sessionId: 'session-1',
      event: 'prompt_or_steer',
      activeTurnIdWitness: 'session-turn:reattached',
      updateSessionMarkerActiveTurn,
    })).resolves.toEqual({
      status: 'recorded',
      activeTurnId: 'session-turn:reattached',
    });
    expect(current.activeTurnId)
      .toBe('session-turn:reattached');
    expect(current.reattachedInterruptedTurnId).toBeUndefined();

    await expect(applyTrackedSessionTurnLifecycle({
      trackedSessions: [current],
      sessionId: 'session-1',
      event: 'prompt_or_steer',
      activeTurnIdWitness: null,
      updateSessionMarkerActiveTurn,
    })).resolves.toEqual({
      status: 'recorded',
      activeTurnId: null,
    });
    expect(current.activeTurnId).toBeUndefined();
    expect(current.agentRuntimeDaemonServiceAdmittedTurnId)
      .toBeUndefined();
    expect(current.agentRuntimeDaemonServiceAdmittedInputId)
      .toBeUndefined();
    expect(current.agentRuntimeDaemonServiceAdmittedUserMessageSeq)
      .toBeUndefined();
    expect(current.agentRuntimeDaemonServiceAdmittedUserMessageSeqs)
      .toBeUndefined();
    expect(updateSessionMarkerActiveTurn).toHaveBeenLastCalledWith({
      pid: 42,
      sessionId: 'session-1',
      activeTurnId: null,
      expectedActiveTurnId: 'session-turn:reattached',
    });
  });

  it('prevents a racing idle witness or stale terminal from retiring a newly admitted turn', async () => {
    const current = tracked({
      activeTurnId: 'session-turn:old',
      reattachedInterruptedTurnId: 'session-turn:stale-reattach',
    });
    let witnessStillCurrent = true;
    const updateSessionMarkerActiveTurn = vi.fn(async () => {
      witnessStillCurrent = false;
      applyTrackedRunnerAgentDaemonServiceAdmission(current, {
        turnId: 'session-turn:admitted',
        inputId: 'input:admitted',
        userMessageSeq: 12,
        userMessageSeqs: [12],
      });
      return true;
    });

    await expect(applyTrackedSessionTurnLifecycle({
      trackedSessions: [current],
      sessionId: 'session-1',
      event: 'prompt_or_steer',
      activeTurnIdWitness: null,
      isIdleWitnessCurrent: () => witnessStillCurrent,
      updateSessionMarkerActiveTurn,
    })).resolves.toEqual({
      status: 'ignored_turn_mismatch',
      activeTurnId: 'session-turn:admitted',
    });
    expect(current.activeTurnId).toBe('session-turn:admitted');
    expect(current.agentRuntimeDaemonServiceAdmittedTurnId).toBe('session-turn:admitted');
    expect(current.agentRuntimeDaemonServiceAdmittedInputId).toBe('input:admitted');
    expect(current.reattachedInterruptedTurnId).toBeUndefined();

    // A pre-I/O stale witness short-circuits without touching the marker.
    updateSessionMarkerActiveTurn.mockClear();
    await expect(applyTrackedSessionTurnLifecycle({
      trackedSessions: [current],
      sessionId: 'session-1',
      event: 'prompt_or_steer',
      activeTurnIdWitness: null,
      isIdleWitnessCurrent: () => false,
      updateSessionMarkerActiveTurn,
    })).resolves.toEqual({
      status: 'ignored_turn_mismatch',
      activeTurnId: 'session-turn:admitted',
    });
    expect(updateSessionMarkerActiveTurn).not.toHaveBeenCalled();

    // A racing terminal whose marker write fails after a newer admission returns ignored_turn_mismatch.
    const racingTracked = tracked({ activeTurnId: 'session-turn:old' });
    const racingMarkerUpdate = vi.fn(async () => {
      applyTrackedRunnerAgentDaemonServiceAdmission(racingTracked, {
        turnId: 'session-turn:new',
        inputId: 'input:new',
        userMessageSeq: 13,
        userMessageSeqs: [13],
      });
      return false;
    });
    await expect(applyTrackedSessionTurnLifecycle({
      trackedSessions: [racingTracked],
      sessionId: 'session-1',
      event: 'assistant_message_end',
      turnId: 'session-turn:old',
      updateSessionMarkerActiveTurn: racingMarkerUpdate,
    })).resolves.toEqual({
      status: 'ignored_turn_mismatch',
      activeTurnId: 'session-turn:new',
    });
    expect(racingTracked.activeTurnId).toBe('session-turn:new');
    expect(racingTracked.agentRuntimeDaemonServiceAdmittedTurnId).toBe('session-turn:new');
  });

  it('fails closed for missing exact identity, ambiguous sessions, and marker failure', async () => {
    const current = tracked({ activeTurnId: 'session-turn:existing' });
    const duplicate = tracked({ pid: 43, sessionRunnerPid: 44, activeTurnId: 'session-turn:other' });
    const updateSessionMarkerActiveTurn = vi.fn(async () => false);

    await expect(applyTrackedSessionTurnLifecycle({
      trackedSessions: [current],
      sessionId: 'session-1',
      event: 'assistant_message_end',
      updateSessionMarkerActiveTurn,
    })).resolves.toEqual({ status: 'ignored_missing_exact_turn', activeTurnId: 'session-turn:existing' });
    await expect(applyTrackedSessionTurnLifecycle({
      trackedSessions: [current, duplicate],
      sessionId: 'session-1',
      event: 'task_started',
      turnId: 'session-turn:replacement',
      updateSessionMarkerActiveTurn,
    })).resolves.toEqual({ status: 'ignored_session_ambiguous', activeTurnId: null });
    await expect(applyTrackedSessionTurnLifecycle({
      trackedSessions: [current],
      sessionId: 'session-1',
      event: 'task_started',
      turnId: 'session-turn:replacement',
      updateSessionMarkerActiveTurn,
    })).resolves.toEqual({ status: 'ignored_marker_not_updated', activeTurnId: 'session-turn:existing' });
    expect(current.activeTurnId).toBe('session-turn:existing');
    expect(updateSessionMarkerActiveTurn).toHaveBeenCalledTimes(1);
  });
});
