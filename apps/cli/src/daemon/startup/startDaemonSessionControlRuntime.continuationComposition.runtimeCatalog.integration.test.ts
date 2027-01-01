import { describe, expect, it, vi } from 'vitest';

import { createConnectedServiceSwitchDeferralQueue } from '../connectedServices/sessionAuthSwitch/connectedServiceSwitchDeferralQueue';
import {
  isSupersededRuntimeAuthFailure,
  resolveConnectedServiceContinuationInterruptionForSwitch,
  resolveConnectedServiceContinuationOriginForSwitch,
  settleSupersedingRuntimeAuthGenerationForSource,
} from './startDaemonSessionControlRuntime';

describe('runtime-v2 connected-service continuation composition', () => {
  it('classifies only the interrupted origin session as continuation-eligible', () => {
    const turnDeferralQueue = createConnectedServiceSwitchDeferralQueue({ timeoutMs: 60_000, disableDeferral: false });
    expect(resolveConnectedServiceContinuationInterruptionForSwitch({
      sessionId: 'session-1',
      interruptedSessionId: 'session-1',
      action: 'hot_applied',
      failureDriven: true,
      turnDeferralQueue,
    })).toBe('provider_failed_turn');
    expect(resolveConnectedServiceContinuationInterruptionForSwitch({
      sessionId: 'session-1',
      interruptedSessionId: 'session-1',
      action: 'restart_requested',
      failureDriven: true,
      turnDeferralQueue,
    })).toBe('provider_failed_turn');
    expect(resolveConnectedServiceContinuationInterruptionForSwitch({
      sessionId: 'session-sibling',
      interruptedSessionId: 'session-1',
      action: 'restart_requested',
      failureDriven: true,
      turnDeferralQueue,
    })).toBe('none');
  });

  it('recognizes an exact-identity superseded report as passive', () => {
    expect(isSupersededRuntimeAuthFailure({
      result: {
        status: 'recovery_superseded',
        reason: 'source_tuple_mismatch',
        serviceId: 'openai-codex',
        groupId: 'group-a',
        profileId: 'profile-stale',
      },
    })).toBe(true);
  });

  it('recognizes an identity-poor superseded report as passive', () => {
    expect(isSupersededRuntimeAuthFailure({
      result: {
        status: 'recovery_superseded',
        reason: 'source_tuple_unavailable',
        serviceId: 'openai-codex',
        groupId: 'group-a',
        profileId: 'profile-stale',
      },
    })).toBe(true);
  });

  it('does not classify non-superseded recovery results as passive supersession', () => {
    expect(isSupersededRuntimeAuthFailure({
      result: { status: 'switch_attempted' },
    })).toBe(false);
  });

  it('reconsumes a superseding runtime-auth target through the existing generation consumer', async () => {
    const consumeCommittedAuthGroupGeneration = vi.fn(async () => ({ outcome: 'adopted_current' as const }));

    await expect(settleSupersedingRuntimeAuthGenerationForSource({
      recovery: {
        status: 'switch_attempted',
        result: {
          status: 'superseded_after_apply',
          activeProfileId: 'profile-current',
          generation: 7,
          credentialRevision: 'csr_cccccccccccccccccccccc',
        },
      },
      serviceId: 'openai-codex',
      groupId: 'group-a',
      sessionId: 'session-1',
      fromProfileId: 'profile-stale',
      consumeCommittedAuthGroupGeneration,
    })).resolves.toBeUndefined();

    expect(consumeCommittedAuthGroupGeneration).toHaveBeenCalledWith({
      committedGeneration: expect.objectContaining({
        provenance: 'runtime_failure',
        decisionCommittedTarget: {
          serviceId: 'happier.agent.codex/openai-codex',
          groupId: 'group-a',
          profileId: 'profile-current',
          generation: 7,
          credentialRevision: 'csr_cccccccccccccccccccccc',
        },
      }),
      switchReason: 'automatic_runtime_failure',
      sessions: [{ sessionId: 'session-1', activity: 'live', fromProfileId: 'profile-stale' }],
      executionAuthority: 'runtime_recovery',
    });
  });

  it('does not report superseding runtime-auth convergence when current generation adoption is not acknowledged', async () => {
    await expect(settleSupersedingRuntimeAuthGenerationForSource({
      recovery: {
        status: 'switch_attempted',
        result: {
          status: 'superseded_after_apply',
          activeProfileId: 'profile-current',
          generation: 7,
          credentialRevision: 'csr_cccccccccccccccccccccc',
        },
      },
      serviceId: 'openai-codex',
      groupId: 'group-a',
      sessionId: 'session-1',
      fromProfileId: 'profile-stale',
      consumeCommittedAuthGroupGeneration: async () => ({ outcome: 'retryable_not_acknowledged' }),
    })).rejects.toMatchObject({
      code: 'connected_service_runtime_auth_superseding_generation_not_acknowledged',
      retryable: true,
    });
  });

  it('does not report superseding runtime-auth convergence when the authoritative target is incomplete', async () => {
    await expect(settleSupersedingRuntimeAuthGenerationForSource({
      recovery: {
        status: 'switch_attempted',
        result: {
          status: 'superseded_after_apply',
          activeProfileId: '',
          generation: 7,
        },
      },
      serviceId: 'openai-codex',
      groupId: 'group-a',
      sessionId: 'session-1',
      fromProfileId: 'profile-stale',
      consumeCommittedAuthGroupGeneration: async () => ({ outcome: 'adopted_current' }),
    })).rejects.toMatchObject({
      code: 'connected_service_runtime_auth_superseding_generation_target_unavailable',
      retryable: true,
    });
  });

  it('resolves continuation origin from current forced-boundary custody and falls back to runner PID for ID-less forced turns', async () => {
    const turnDeferralQueue = createConnectedServiceSwitchDeferralQueue({ timeoutMs: 60_000, disableDeferral: true });

    // Clean boundary and none never produce a continuation origin.
    expect(resolveConnectedServiceContinuationOriginForSwitch({
      sessionId: 'session-1',
      interruption: 'clean_boundary',
      explicitOriginId: 'stale-marker',
      fallbackPid: 4242,
      turnDeferralQueue,
    })).toBeNull();
    expect(resolveConnectedServiceContinuationOriginForSwitch({
      sessionId: 'session-1',
      interruption: 'none',
      explicitOriginId: 'stale-marker',
      fallbackPid: 4242,
      turnDeferralQueue,
    })).toBeNull();

    // Identified forced turn uses current queue custody rather than stale explicit/marker origin.
    turnDeferralQueue.recordTurnLifecycleEvent({ sessionId: 'session-1', event: 'task_started', turnId: 'turn-live' });
    expect(resolveConnectedServiceContinuationOriginForSwitch({
      sessionId: 'session-1',
      interruption: 'provider_failed_turn',
      turnDeferralQueue,
    })).toBeNull();
    await turnDeferralQueue.requestSwitch({
      sessionId: 'session-1',
      policy: 'defer_until_turn_boundary',
      source: 'manual',
      target: { serviceId: 'openai-codex', profileId: 'next', groupId: 'g1', generation: 2 },
      runSwitch: async (_signal, ctx) => { ctx?.commitForcedBoundary(); },
    });
    expect(resolveConnectedServiceContinuationOriginForSwitch({
      sessionId: 'session-1',
      interruption: resolveConnectedServiceContinuationInterruptionForSwitch({
        sessionId: 'session-1',
        interruptedSessionId: 'session-1',
        action: 'restart_requested',
        failureDriven: true,
        turnDeferralQueue,
      }),
      explicitOriginId: 'stale-marker',
      fallbackPid: 4242,
      turnDeferralQueue,
    })).toBe('turn-live');

    // Legacy ID-less forced turn uses deterministic PID fallback instead of borrowing stale marker.
    turnDeferralQueue.recordTurnLifecycleEvent({ sessionId: 'session-2', event: 'prompt_or_steer' });
    await turnDeferralQueue.requestSwitch({
      sessionId: 'session-2',
      policy: 'defer_until_turn_boundary',
      source: 'manual',
      target: { serviceId: 'openai-codex', profileId: 'next', groupId: 'g1', generation: 2 },
      runSwitch: async (_signal, ctx) => { ctx?.commitForcedBoundary(); },
    });
    expect(resolveConnectedServiceContinuationOriginForSwitch({
      sessionId: 'session-2',
      interruption: resolveConnectedServiceContinuationInterruptionForSwitch({
        sessionId: 'session-2',
        interruptedSessionId: 'session-2',
        action: 'restart_requested',
        groupSwitchTriggerReason: 'usage_limit',
        turnDeferralQueue,
      }),
      explicitOriginId: 'stale-marker',
      fallbackPid: 7777,
      turnDeferralQueue,
    })).toBe('forced-restart-pid:7777');
  });

});
