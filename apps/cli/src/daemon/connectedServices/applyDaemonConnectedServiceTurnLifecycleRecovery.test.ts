import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type {
  ConnectedServiceAuthGroupMemberStateV1,
  ConnectedServiceAuthGroupV1,
  ConnectedServiceId,
} from '@happier-dev/protocol';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { Credentials } from '@/persistence';
import type { SpawnSessionOptions } from '@/rpc/handlers/registerSessionHandlers';
import type { TrackedSession } from '@/daemon/types';
import { createRestartCompletionWaiters } from '@/daemon/plannedRunnerRestart/completionWaiters';
import { requestPlannedRunnerRestart } from '@/daemon/plannedRunnerRestart/requestPlannedRunnerRestart';
import { resolveSessionRunnerActivityDisabledReason } from '@/daemon/sessionRunnerRuntime/resolveActivityDisabledReason';
import { persistMemberRuntimeStateWithPositiveEvidence } from './accountGroups/memberRuntimeState';
import { DEFAULT_CONNECTED_SERVICE_AUTH_GROUP_POLICY_V1 } from './accountGroups/selection/selectConnectedServiceAuthGroupCandidate';
import { normalizeConnectedServiceAuthGroupPolicy } from './accountGroups/switching/buildConnectedServiceAuthGroupSwitchState';
import { applyDaemonConnectedServiceTurnLifecycleRecovery } from './applyDaemonConnectedServiceTurnLifecycleRecovery';
import { createConnectedServiceContinuationMessageDispatcher } from './continuation/createConnectedServiceContinuationMessageDispatcher';
import { createConnectedServiceRecoverySupersessionCleaner } from './continuation/continuationRecoverySupersession';
import { createConnectedServiceProviderActivityProofRecorder } from './recovery/providerActivityProofRecorder';
import { continueAfterForcedAuthUpdateRestart } from './refresh/continueAfterForcedAuthUpdateRestart';
import { RuntimeAuthRecoveryScheduler } from './runtimeAuth/RuntimeAuthRecoveryScheduler';
import { buildRuntimeAuthRecoveryKey } from './runtimeAuth/recoveryKey/runtimeAuthRecoveryKey';
import {
  enqueueRuntimeAuthFailureReportOutboxItem,
  readRuntimeAuthFailureReportOutboxItems,
  removeRuntimeAuthFailureReportOutboxItemsForSession,
} from './runtimeAuth/reportOutbox/runtimeAuthFailureReportOutbox';
import type { ConnectedServiceRuntimeBindingIdentity } from './runtimeRegistry/target';
import { createConnectedServiceSwitchDeferralQueue } from './sessionAuthSwitch/connectedServiceSwitchDeferralQueue';
import { requestConnectedServiceSessionRestartSignal } from './sessionAuthSwitch/requestConnectedServiceSessionRestartSignal';
import { TemporaryThrottleRecoveryScheduler } from './temporaryThrottle/TemporaryThrottleRecoveryScheduler';
import { UsageLimitRecoveryScheduler } from './usageLimitRecovery/UsageLimitRecoveryScheduler';

const SERVICE_ID: ConnectedServiceId = 'openai-codex';
const GROUP_ID = 'main-group';
const SESSION_ID = 'sess-recovery-1';

const dummyCredentials: Credentials = {
  token: 'happy-token',
  encryption: { type: 'legacy', secret: new Uint8Array(32).fill(7) },
};

function createTrackedSession(overrides: Partial<TrackedSession> = {}): TrackedSession {
  return {
    startedBy: 'daemon',
    pid: 4242,
    happySessionId: SESSION_ID,
    processCommandHash: 'hash-1',
    spawnOptions: {
      directory: '/tmp/workspace',
      backendTarget: { kind: 'builtInAgent', agentId: 'codex' },
      resume: 'codex-thread-1',
    } satisfies SpawnSessionOptions,
    ...overrides,
  };
}

function createAuthGroupStore(input: Readonly<{
  activeProfileId: string;
  generation: number;
  memberStates: Readonly<Record<string, ConnectedServiceAuthGroupMemberStateV1>>;
}>) {
  let group: ConnectedServiceAuthGroupV1 = {
    v: 1,
    serviceId: SERVICE_ID,
    groupId: GROUP_ID,
    displayName: 'Main Group',
    activeProfileId: input.activeProfileId,
    generation: input.generation,
    runtimeStateRevision: 1,
    state: {},
    policy: DEFAULT_CONNECTED_SERVICE_AUTH_GROUP_POLICY_V1,
    members: Object.entries(input.memberStates).map(([profileId, state], index) => ({
      v: 1,
      serviceId: SERVICE_ID,
      groupId: GROUP_ID,
      profileId,
      priority: index + 1,
      enabled: true,
      createdAt: 1,
      updatedAt: 1,
      state,
    })),
    createdAt: 1,
    updatedAt: 1,
  };

  return {
    readGroup: () => group,
    setGenerationAndActive: (activeProfileId: string, generation: number) => {
      group = { ...group, activeProfileId, generation };
    },
    setMemberState: (profileId: string, state: ConnectedServiceAuthGroupMemberStateV1) => {
      group = {
        ...group,
        runtimeStateRevision: group.runtimeStateRevision + 1,
        members: group.members.map((member) => (
          member.profileId === profileId ? { ...member, state } : member
        )),
      };
    },
    api: {
      getConnectedServiceAuthGroup: async () => group,
      updateConnectedServiceAuthGroupRuntimeState: async (update: Readonly<{
        memberStates: ReadonlyArray<Readonly<{ profileId: string; state: ConnectedServiceAuthGroupMemberStateV1 }>>;
      }>) => {
        const byProfileId = new Map(update.memberStates.map((entry) => [entry.profileId, entry.state]));
        group = {
          ...group,
          runtimeStateRevision: group.runtimeStateRevision + 1,
          members: group.members.map((member) => (
            byProfileId.has(member.profileId)
              ? { ...member, state: byProfileId.get(member.profileId)! }
              : member
          )),
        };
        return group;
      },
    },
  };
}

function createComposedHarness(input: Readonly<{
  outboxDir: string;
  initialNowMs: number;
  initialBindings: ConnectedServiceRuntimeBindingIdentity[];
  authGroupStore: ReturnType<typeof createAuthGroupStore>;
  emitSessionEvent?: (sessionId: string, event: unknown) => void;
  beforeOutboxRemoval?: () => Promise<void>;
}>) {
  let nowMs = input.initialNowMs;
  let currentBindings = input.initialBindings;

  const queue = createConnectedServiceSwitchDeferralQueue({
    timeoutMs: 1_000,
    disableDeferral: false,
    emitSessionEvent: input.emitSessionEvent,
    nowMs: () => nowMs,
  });
  const runtimeAuthRecoveryScheduler = new RuntimeAuthRecoveryScheduler({
    nowMs: () => nowMs,
    baseBackoffMs: 100,
    maxBackoffMs: 1_000,
    jitterMs: () => 0,
    recover: async () => ({ status: 'credential_refreshed' }),
  });
  const usageLimitRecoveryScheduler = new UsageLimitRecoveryScheduler({
    nowMs: () => nowMs,
  });
  const temporaryThrottleRecoveryScheduler = new TemporaryThrottleRecoveryScheduler({
    nowMs: () => nowMs,
    jitterMs: () => 0,
  });
  const recordProviderActivityProof = createConnectedServiceProviderActivityProofRecorder({
    runtimeAuthRecovery: {
      readForSession: (sessionId) => runtimeAuthRecoveryScheduler.readForSession(sessionId),
      markProviderOutcomeProofByKey: async (markInput) =>
        await runtimeAuthRecoveryScheduler.markProviderOutcomeProofByKey(markInput),
    },
    usageLimitRecovery: {
      markProviderOutcomeProofForSession: async (markInput) =>
        await usageLimitRecoveryScheduler.markProviderOutcomeProofForSession(markInput),
    },
    nowMs: () => nowMs,
  });
  const clearRecoveryAfterSupersession = createConnectedServiceRecoverySupersessionCleaner({
    removeReportOutboxItemsForSession: async (sessionId, options) => {
      await input.beforeOutboxRemoval?.();
      await removeRuntimeAuthFailureReportOutboxItemsForSession({
        outboxDir: input.outboxDir,
        sessionId,
        ...options,
      });
    },
  });

  const applyLifecycle = (params: Readonly<{
    tracked: TrackedSession;
    event: 'prompt_or_steer' | 'task_started' | 'assistant_message_end' | 'turn_cancelled';
    terminalStatus?: 'completed' | 'failed';
    turnId?: string;
    activeTurnId?: string | null;
    updateSessionMarkerActiveTurn?: (args: Readonly<{ pid: number; sessionId: string; activeTurnId: string | null }>) => Promise<boolean>;
  }>) => applyDaemonConnectedServiceTurnLifecycleRecovery({
    trackedSessions: [params.tracked],
    turnDeferralQueue: queue,
    sessionId: SESSION_ID,
    event: params.event,
    ...(params.terminalStatus ? { terminalStatus: params.terminalStatus } : {}),
    ...(params.turnId ? { turnId: params.turnId } : {}),
    ...(params.activeTurnId !== undefined ? { activeTurnId: params.activeTurnId } : {}),
    observedAtMs: nowMs,
    ...(params.updateSessionMarkerActiveTurn
      ? { updateSessionMarkerActiveTurn: params.updateSessionMarkerActiveTurn }
      : {}),
    readRuntimeBindings: () => currentBindings,
    readRuntimeAuthRecoveryIntents: (sessionId) => runtimeAuthRecoveryScheduler.readForSession(sessionId),
    readTemporaryThrottleIntent: (sessionId) => temporaryThrottleRecoveryScheduler.read(sessionId),
    recordTemporaryThrottleTurnLifecycle: async (throttleInput) => {
      await temporaryThrottleRecoveryScheduler.recordTurnLifecycle(throttleInput);
    },
    recordProviderActivityProof,
    clearMemberRuntimeStateWithPositiveEvidence: async ({ activeBindings, evidence }) => {
      for (const active of activeBindings) {
        if (!active.groupId || active.generation === null) continue;
        await persistMemberRuntimeStateWithPositiveEvidence({
          api: input.authGroupStore.api,
          serviceId: active.serviceId,
          groupId: active.groupId,
          profileId: active.profileId,
          generation: active.generation,
          evidence,
          normalizePolicy: normalizeConnectedServiceAuthGroupPolicy,
        });
      }
    },
    clearRecoveryAfterSupersession,
  });

  return {
    getNowMs: () => nowMs,
    setNowMs: (next: number) => { nowMs = next; },
    setBindings: (next: ConnectedServiceRuntimeBindingIdentity[]) => { currentBindings = next; },
    queue,
    runtimeAuthRecoveryScheduler,
    usageLimitRecoveryScheduler,
    temporaryThrottleRecoveryScheduler,
    applyLifecycle,
    dispose: () => {
      queue.cancelAll('daemon_shutdown');
      runtimeAuthRecoveryScheduler.dispose();
      usageLimitRecoveryScheduler.dispose();
      temporaryThrottleRecoveryScheduler.dispose();
    },
  };
}

describe('applyDaemonConnectedServiceTurnLifecycleRecovery composed regression', () => {
  const tempDirs: string[] = [];
  const disposables: Array<() => void> = [];

  afterEach(async () => {
    for (const dispose of disposables.splice(0)) dispose();
    for (const dir of tempDirs.splice(0)) {
      await rm(dir, { recursive: true, force: true });
    }
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  async function createOutboxDir(): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), 'happier-turn-lifecycle-recovery-'));
    tempDirs.push(dir);
    return dir;
  }

  it('keeps B recovery state and pending failure reports intact when B starts and arms recovery during A held terminal marker write', async () => {
    const outboxDir = await createOutboxDir();
    const authGroupStore = createAuthGroupStore({
      activeProfileId: 'backup',
      generation: 2,
      memberStates: {
        primary: {},
        backup: {},
        tertiary: {},
      },
    });
    const harness = createComposedHarness({
      outboxDir,
      initialNowMs: 10_000,
      initialBindings: [{
        serviceId: SERVICE_ID,
        groupId: GROUP_ID,
        profileId: 'backup',
        generation: 2,
        credentialRevision: null,
      }],
      authGroupStore,
    });
    disposables.push(harness.dispose);
    const tracked = createTrackedSession();

    await harness.applyLifecycle({
      tracked,
      event: 'prompt_or_steer',
      turnId: 'turn-A',
      updateSessionMarkerActiveTurn: async () => true,
    });

    // Hold A's completed terminal marker write.
    let releaseMarkerWriteA!: (updated: boolean) => void;
    const heldMarkerWriteA = new Promise<boolean>((resolve) => { releaseMarkerWriteA = resolve; });
    const endTurnAPromise = harness.applyLifecycle({
      tracked,
      event: 'assistant_message_end',
      terminalStatus: 'completed',
      turnId: 'turn-A',
      updateSessionMarkerActiveTurn: async () => await heldMarkerWriteA,
    });

    // Queue-first admission settled A immediately before marker persistence.
    expect(harness.queue.isTurnInFlight(SESSION_ID)).toBe(false);

    // While A's terminal marker write is held, B starts and arms recovery on new bindings.
    harness.setNowMs(10_050);
    await harness.applyLifecycle({
      tracked,
      event: 'prompt_or_steer',
      turnId: 'turn-B',
      updateSessionMarkerActiveTurn: async () => true,
    });

    const recoveryKeyB = buildRuntimeAuthRecoveryKey({
      sessionId: SESSION_ID,
      serviceId: SERVICE_ID,
      profileId: 'backup',
      groupId: GROUP_ID,
    });
    const attemptB = await harness.runtimeAuthRecoveryScheduler.beginClassifiedFailure({
      reportId: 'runtime-auth-report:turn-b-failure',
      sessionId: SESSION_ID,
      switchesThisTurn: 0,
      classification: {
        kind: 'usage_limit',
        serviceId: SERVICE_ID,
        profileId: 'backup',
        groupId: GROUP_ID,
        groupGeneration: 2,
        resetsAtMs: 60_000,
        planType: null,
        rateLimits: null,
        source: 'structured_provider_error',
      },
    });
    await harness.runtimeAuthRecoveryScheduler.markAwaitingProviderOutcomeProofForResultByKey({
      recoveryKey: recoveryKeyB,
      expectedAttemptId: attemptB.attemptId,
      result: {
        status: 'switched',
        activeProfileId: 'tertiary',
        generation: 3,
      },
    });
    harness.setBindings([{
      serviceId: SERVICE_ID,
      groupId: GROUP_ID,
      profileId: 'tertiary',
      generation: 3,
      credentialRevision: null,
    }]);
    authGroupStore.setGenerationAndActive('tertiary', 3);
    authGroupStore.setMemberState('tertiary', {
      authInvalidUntilMs: 90_000,
      credentialHealthStatus: 'needs_reauth',
      lastFailureKind: 'auth_failed',
      lastObservedAtMs: 10_050,
    });
    await harness.usageLimitRecoveryScheduler.upsertScheduled({
      sessionId: SESSION_ID,
      intent: {
        v: 1,
        status: 'waiting',
        issueFingerprint: 'usage-limit:turn-b',
        armedAtMs: 10_050,
        resetAtMs: 60_000,
        nextCheckAtMs: 60_000,
        attemptCount: 0,
        maxAttempts: 3,
        lastProbeError: null,
        resumePromptMode: 'standard',
        runtimeAuthRecoveryAttemptId: attemptB.attemptId,
        selectedAuth: {
          kind: 'group',
          serviceId: SERVICE_ID,
          groupId: GROUP_ID,
          profileId: 'tertiary',
        },
      },
    });
    await harness.temporaryThrottleRecoveryScheduler.enable({
      sessionId: SESSION_ID,
      issueFingerprint: 'capacity:turn-b',
      retryAfterMs: 30_000,
      continuation: {
        interruptedOriginId: 'turn-B',
        resumePromptMode: 'standard',
        recoveryKind: 'capacity',
      },
    });
    const enqueuedB = await enqueueRuntimeAuthFailureReportOutboxItem({
      outboxDir,
      nowMs: () => 10_050,
      report: {
        reportId: 'runtime-auth-report:turn-b-outbox',
        sessionId: SESSION_ID,
        switchesThisTurn: 1,
        classification: {
          kind: 'usage_limit',
          serviceId: SERVICE_ID,
          profileId: 'backup',
          groupId: GROUP_ID,
          groupGeneration: 2,
          resetsAtMs: 60_000,
          planType: null,
          rateLimits: null,
          source: 'structured_provider_error',
        },
      },
    });
    expect(enqueuedB.status).toBe('enqueued');

    // Release A's delayed terminal marker write after B's recovery is armed.
    harness.setNowMs(10_200);
    releaseMarkerWriteA(true);
    await expect(endTurnAPromise).resolves.toEqual({
      trackedTurnResult: { status: 'ignored_turn_mismatch', activeTurnId: 'turn-B' },
      deferralAccepted: true,
    });

    // B's recovery state, positive-evidence blockers, and pending failure report remain intact.
    expect(harness.runtimeAuthRecoveryScheduler.readByKey(recoveryKeyB)).toMatchObject({
      status: 'resumed_awaiting_proof',
      attemptId: attemptB.attemptId,
      pendingTargetProfileId: 'tertiary',
      pendingTargetGeneration: 3,
    });
    expect(harness.usageLimitRecoveryScheduler.read(SESSION_ID)).toMatchObject({
      status: 'waiting',
      issueFingerprint: 'usage-limit:turn-b',
      runtimeAuthRecoveryAttemptId: attemptB.attemptId,
    });
    expect(harness.temporaryThrottleRecoveryScheduler.read(SESSION_ID)).toMatchObject({
      status: 'waiting',
      capacityFailureCount: 1,
    });
    const tertiaryMember = authGroupStore.readGroup().members.find((member) => member.profileId === 'tertiary');
    expect(tertiaryMember?.state).toMatchObject({
      authInvalidUntilMs: 90_000,
      credentialHealthStatus: 'needs_reauth',
      lastFailureKind: 'auth_failed',
      lastObservedAtMs: 10_050,
    });
    const remainingOutbox = await readRuntimeAuthFailureReportOutboxItems({ outboxDir });
    expect(remainingOutbox).toHaveLength(1);
    expect(remainingOutbox[0]?.reportId).toBe('runtime-auth-report:turn-b-outbox');
    expect(tracked.activeTurnId).toBe('turn-B');
    expect(harness.queue.isTurnInFlight(SESSION_ID)).toBe(true);
  });

  it.each([
    { label: 'later millisecond during marker write', turnBTimestampMs: 10_050, holdOutboxRemoval: false },
    { label: 'same millisecond during marker write', turnBTimestampMs: 10_000, holdOutboxRemoval: false },
    { label: 'clock moves back after marker write', turnBTimestampMs: 9_999, holdOutboxRemoval: true },
  ])('preserves B pending outbox report when B starts during A cancellation ($label)', async ({ turnBTimestampMs, holdOutboxRemoval }) => {
    const outboxDir = await createOutboxDir();
    const authGroupStore = createAuthGroupStore({
      activeProfileId: 'primary',
      generation: 1,
      memberStates: { primary: {} },
    });
    let armOutboxRemovalHold = false;
    let heldOutboxRemovalCalls = 0;
    let notifyOutboxRemovalStarted!: () => void;
    const outboxRemovalStarted = new Promise<void>((resolve) => { notifyOutboxRemovalStarted = resolve; });
    let releaseOutboxRemoval!: () => void;
    const outboxRemovalHeld = new Promise<void>((resolve) => { releaseOutboxRemoval = resolve; });
    const harness = createComposedHarness({
      outboxDir,
      initialNowMs: 10_000,
      initialBindings: [{
        serviceId: SERVICE_ID,
        groupId: GROUP_ID,
        profileId: 'primary',
        generation: 1,
        credentialRevision: null,
      }],
      authGroupStore,
      ...(holdOutboxRemoval ? {
        beforeOutboxRemoval: async () => {
          if (!armOutboxRemovalHold) return;
          armOutboxRemovalHold = false;
          heldOutboxRemovalCalls += 1;
          notifyOutboxRemovalStarted();
          await outboxRemovalHeld;
        },
      } : {}),
    });
    let releaseCancelMarkerA: ((updated: boolean) => void) | undefined;
    disposables.push(() => {
      releaseCancelMarkerA?.(true);
      releaseOutboxRemoval();
      harness.dispose();
    });
    const tracked = createTrackedSession();

    await harness.applyLifecycle({
      tracked,
      event: 'prompt_or_steer',
      turnId: 'turn-A',
      updateSessionMarkerActiveTurn: async () => true,
    });

    // prompt_or_steer also runs outbox supersession cleanup; arm the hold only for A's turn_cancelled.
    armOutboxRemovalHold = holdOutboxRemoval;

    const heldCancelMarkerA = new Promise<boolean>((resolve) => { releaseCancelMarkerA = resolve; });
    const cancelTurnAPromise = harness.applyLifecycle({
      tracked,
      event: 'turn_cancelled',
      turnId: 'turn-A',
      updateSessionMarkerActiveTurn: async () => await heldCancelMarkerA,
    });
    expect(harness.queue.isTurnInFlight(SESSION_ID)).toBe(false);
    if (holdOutboxRemoval) {
      releaseCancelMarkerA!(true);
      await outboxRemovalStarted;
      expect(tracked.activeTurnId).toBeUndefined();
    }

    // Start B via task_started (does not itself clear outbox) and enqueue B's pending report.
    harness.setNowMs(turnBTimestampMs);
    await harness.applyLifecycle({
      tracked,
      event: 'task_started',
      turnId: 'turn-B',
      updateSessionMarkerActiveTurn: async () => true,
    });
    await enqueueRuntimeAuthFailureReportOutboxItem({
      outboxDir,
      nowMs: () => turnBTimestampMs,
      report: {
        reportId: 'runtime-auth-report:turn-b-pending',
        sessionId: SESSION_ID,
        switchesThisTurn: 0,
        classification: {
          kind: 'auth_expired',
          serviceId: SERVICE_ID,
          profileId: 'primary',
          groupId: GROUP_ID,
          groupGeneration: 1,
          resetsAtMs: null,
          planType: null,
          rateLimits: null,
          source: 'structured_provider_error',
        },
      },
    });

    // Release the boundary where A's old cancellation is held.
    harness.setNowMs(turnBTimestampMs + 100);
    if (holdOutboxRemoval) {
      releaseOutboxRemoval();
    } else {
      releaseCancelMarkerA!(true);
    }
    await expect(cancelTurnAPromise).resolves.toEqual(
      holdOutboxRemoval
        ? {
          trackedTurnResult: { status: 'recorded', activeTurnId: null },
          deferralAccepted: true,
        }
        : {
          trackedTurnResult: { status: 'ignored_turn_mismatch', activeTurnId: 'turn-B' },
          deferralAccepted: true,
        },
    );

    if (holdOutboxRemoval) {
      expect(heldOutboxRemovalCalls).toBe(1);
    }
    const remaining = await readRuntimeAuthFailureReportOutboxItems({ outboxDir });
    expect(remaining).toHaveLength(1);
    expect(remaining[0]?.reportId).toBe('runtime-auth-report:turn-b-pending');
    expect(harness.queue.getActiveTurnId(SESSION_ID)).toBe('turn-B');
    expect(tracked.activeTurnId).toBe('turn-B');
  });

  it('settles the restart boundary immediately and still applies A eligible recovery effects when delayed with no superseding turn', async () => {
    vi.useFakeTimers();
    const outboxDir = await createOutboxDir();
    const kill = vi.spyOn(process, 'kill').mockReturnValue(true);
    const emitSessionEvent = vi.fn();
    const sendMessage = vi.fn(async (input: Readonly<{ localId?: string }>) => ({
      ok: true as const,
      sessionId: SESSION_ID,
      localId: input.localId ?? 'local-1',
      waited: false,
    }));
    const dispatcher = createConnectedServiceContinuationMessageDispatcher({
      credentials: dummyCredentials,
      sendMessage,
    });
    const authGroupStore = createAuthGroupStore({
      activeProfileId: 'backup',
      generation: 2,
      memberStates: {
        primary: {},
        backup: {
          authInvalidUntilMs: 50_000,
          credentialHealthStatus: 'needs_reauth',
          lastFailureKind: 'auth_failed',
          lastObservedAtMs: 9_000,
        },
      },
    });
    const harness = createComposedHarness({
      outboxDir,
      initialNowMs: 9_000,
      initialBindings: [{
        serviceId: SERVICE_ID,
        groupId: GROUP_ID,
        profileId: 'backup',
        generation: 2,
        credentialRevision: null,
      }],
      authGroupStore,
      emitSessionEvent,
    });
    disposables.push(harness.dispose);
    const tracked = createTrackedSession();
    const pidToTrackedSession = new Map<number, TrackedSession>([[tracked.pid, tracked]]);
    const restartRequestedPids = new Set<number>();
    const completionWaiters = createRestartCompletionWaiters({ timeoutMs: 60_000 });

    // Arm A's pre-existing recovery intents at t=9_000.
    const recoveryKeyA = buildRuntimeAuthRecoveryKey({
      sessionId: SESSION_ID,
      serviceId: SERVICE_ID,
      profileId: 'primary',
      groupId: GROUP_ID,
    });
    const attemptA = await harness.runtimeAuthRecoveryScheduler.beginClassifiedFailure({
      reportId: 'runtime-auth-report:turn-a-recovery',
      sessionId: SESSION_ID,
      switchesThisTurn: 0,
      classification: {
        kind: 'usage_limit',
        serviceId: SERVICE_ID,
        profileId: 'primary',
        groupId: GROUP_ID,
        groupGeneration: 1,
        resetsAtMs: 60_000,
        planType: null,
        rateLimits: null,
        source: 'structured_provider_error',
      },
    });
    await harness.runtimeAuthRecoveryScheduler.markAwaitingProviderOutcomeProofForResultByKey({
      recoveryKey: recoveryKeyA,
      expectedAttemptId: attemptA.attemptId,
      result: {
        status: 'switched',
        activeProfileId: 'backup',
        generation: 2,
      },
    });
    await harness.usageLimitRecoveryScheduler.upsertScheduled({
      sessionId: SESSION_ID,
      intent: {
        v: 1,
        status: 'waiting',
        issueFingerprint: 'usage-limit:turn-a',
        armedAtMs: 9_000,
        resetAtMs: 60_000,
        nextCheckAtMs: 60_000,
        attemptCount: 0,
        maxAttempts: 3,
        lastProbeError: null,
        resumePromptMode: 'standard',
        runtimeAuthRecoveryAttemptId: attemptA.attemptId,
        selectedAuth: {
          kind: 'group',
          serviceId: SERVICE_ID,
          groupId: GROUP_ID,
          profileId: 'backup',
        },
      },
    });
    await harness.temporaryThrottleRecoveryScheduler.enable({
      sessionId: SESSION_ID,
      issueFingerprint: 'capacity:turn-a',
      retryAfterMs: 30_000,
      continuation: {
        interruptedOriginId: 'turn-0',
        resumePromptMode: 'standard',
        recoveryKind: 'capacity',
      },
    });

    // Start turn A at t=9_500 and defer a planned runner restart.
    harness.setNowMs(9_500);
    await harness.applyLifecycle({
      tracked,
      event: 'prompt_or_steer',
      turnId: 'turn-A',
      updateSessionMarkerActiveTurn: async () => true,
    });

    const restartPromise = (async () => {
      const restart = await requestPlannedRunnerRestart({
        sessionId: SESSION_ID,
        tracked,
        reason: 'connected_service_switch',
        deferral: {
          kind: 'connected_service_switch',
          source: 'automatic',
          policy: 'defer_until_turn_boundary',
          target: { serviceId: SERVICE_ID, profileId: 'backup', groupId: GROUP_ID, generation: 2 },
          deferralTimeoutMs: 1_000,
          turnDeferralQueue: harness.queue,
        },
        completionWaiters,
        awaitCompletion: true,
        restartRequestedPids,
        pidToTrackedSession,
        isProcessSafeToSignal: async () => true,
        canSignal: () => resolveSessionRunnerActivityDisabledReason(SESSION_ID, {
          isTurnInProgress: (id) => harness.queue.isTurnInFlight(id),
        }) ?? true,
        requestSignal: ({ runnerPid, shouldSignal, onSignalFailure, onProcessAlreadyMissing }) =>
          requestConnectedServiceSessionRestartSignal({
            pid: runnerPid,
            delayMs: 500,
            shouldSignal,
            onSignalFailure,
            onProcessAlreadyMissing,
          }),
        logDebug: () => {},
      });
      if (restart.signaled && restart.interruptedTurn) {
        await continueAfterForcedAuthUpdateRestart({
          sessionId: SESSION_ID,
          previousPid: tracked.pid,
          trigger: 'reconnect_propagation',
          interruptedLiveTurn: true,
          interruptedOriginId: restart.interruptedTurn.originId,
          completion: restart.completion,
          resolveResumePromptMode: async () => 'standard',
          readCustomResumePrompt: () => null,
          enqueueContinuation: (params) => dispatcher.enqueueInterruptedOriginContinuation(params),
        });
      }
      return restart;
    })();

    // Deferral timer expires; signal admission waits 500ms.
    await vi.advanceTimersByTimeAsync(1_000);
    expect(kill).not.toHaveBeenCalled();
    expect(harness.queue.getTurnLifecycleState(SESSION_ID).forcedSwitchInterruptedLiveTurn).toBe(true);

    // Turn A completes at t=10_500 with its marker write held.
    harness.setNowMs(10_500);
    let releaseMarkerWriteA!: (updated: boolean) => void;
    const heldMarkerWriteA = new Promise<boolean>((resolve) => { releaseMarkerWriteA = resolve; });
    const endTurnAPromise = harness.applyLifecycle({
      tracked,
      event: 'assistant_message_end',
      terminalStatus: 'completed',
      turnId: 'turn-A',
      updateSessionMarkerActiveTurn: async () => await heldMarkerWriteA,
    });

    // Restart boundary settles immediately while marker persistence is still held.
    expect(harness.queue.getTurnLifecycleState(SESSION_ID)).toMatchObject({
      inFlight: false,
      lastEvent: 'assistant_message_end',
      forcedSwitchInterruptedLiveTurn: false,
    });

    // Signal admission proceeds cleanly without forced interruption or continuation while A is held.
    await vi.advanceTimersByTimeAsync(500);
    expect(kill).toHaveBeenCalledTimes(1);
    harness.queue.cancelSession(SESSION_ID, 'session_restarting');
    completionWaiters.settle(SESSION_ID, tracked.pid, { ok: true, next: { pid: tracked.pid + 1 } });

    const restartResult = await restartPromise;
    expect(restartResult).toEqual({
      signaled: true,
      completion: { ok: true, next: { pid: tracked.pid + 1 } },
    });
    expect(sendMessage).not.toHaveBeenCalled();
    expect(emitSessionEvent).toHaveBeenCalledWith(SESSION_ID, expect.objectContaining({
      type: 'connected_service_account_switch_deferral_completed',
      reason: 'completed_at_boundary',
      outcome: 'proceeded',
    }));

    // Release A's marker write (no superseding turn B entered the queue).
    harness.setNowMs(11_000);
    releaseMarkerWriteA(true);
    await expect(endTurnAPromise).resolves.toEqual({
      trackedTurnResult: { status: 'recorded', activeTurnId: null },
      deferralAccepted: true,
    });

    // All of A's own eligible recovery effects apply.
    expect(harness.runtimeAuthRecoveryScheduler.readByKey(recoveryKeyA)).toMatchObject({
      status: 'recovered',
      attemptId: attemptA.attemptId,
    });
    expect(harness.usageLimitRecoveryScheduler.read(SESSION_ID)).toMatchObject({
      status: 'cancelled',
      runtimeAuthRecoveryAttemptId: attemptA.attemptId,
    });
    expect(harness.temporaryThrottleRecoveryScheduler.read(SESSION_ID)).toBeNull();
    const backupMember = authGroupStore.readGroup().members.find((member) => member.profileId === 'backup');
    expect(backupMember?.state.authInvalidUntilMs).toBeUndefined();
    expect(backupMember?.state.credentialHealthStatus).toBeUndefined();
  });

  it('keeps a report written in the same millisecond as cancellation without a new turn', async () => {
    const outboxDir = await createOutboxDir();
    const authGroupStore = createAuthGroupStore({
      activeProfileId: 'primary',
      generation: 1,
      memberStates: { primary: {} },
    });
    const harness = createComposedHarness({
      outboxDir,
      initialNowMs: 10_000,
      initialBindings: [{
        serviceId: SERVICE_ID,
        groupId: GROUP_ID,
        profileId: 'primary',
        generation: 1,
        credentialRevision: null,
      }],
      authGroupStore,
    });
    disposables.push(harness.dispose);
    const tracked = createTrackedSession();

    await harness.applyLifecycle({
      tracked,
      event: 'prompt_or_steer',
      turnId: 'turn-A',
      updateSessionMarkerActiveTurn: async () => true,
    });

    // Enqueue A's own outbox report before A is cancelled.
    await enqueueRuntimeAuthFailureReportOutboxItem({
      outboxDir,
      nowMs: () => 9_900,
      report: {
        reportId: 'runtime-auth-report:old-turn-a',
        sessionId: SESSION_ID,
        switchesThisTurn: 0,
        classification: {
          kind: 'auth_expired',
          serviceId: SERVICE_ID,
          profileId: 'primary',
          groupId: GROUP_ID,
          groupGeneration: 1,
          resetsAtMs: null,
          planType: null,
          rateLimits: null,
          source: 'structured_provider_error',
        },
      },
    });

    // Hold A's turn_cancelled marker write at t=10_000.
    let releaseCancelA!: (updated: boolean) => void;
    const heldCancelA = new Promise<boolean>((resolve) => { releaseCancelA = resolve; });
    const cancelAPromise = harness.applyLifecycle({
      tracked,
      event: 'turn_cancelled',
      turnId: 'turn-A',
      updateSessionMarkerActiveTurn: async () => await heldCancelA,
    });

    // A second report arrives while the cancellation is held, with the same wall-clock timestamp.
    await enqueueRuntimeAuthFailureReportOutboxItem({
      outboxDir,
      nowMs: () => 10_000,
      report: {
        reportId: 'runtime-auth-report:newer-failure',
        sessionId: SESSION_ID,
        switchesThisTurn: 0,
        classification: {
          kind: 'usage_limit',
          serviceId: SERVICE_ID,
          profileId: 'primary',
          groupId: GROUP_ID,
          groupGeneration: 1,
          resetsAtMs: 90_000,
          planType: null,
          rateLimits: null,
          source: 'structured_provider_error',
        },
      },
    });

    harness.setNowMs(10_200);
    releaseCancelA(true);
    await cancelAPromise;

    // Only the report known to predate cancellation can be cleared.
    const remaining = await readRuntimeAuthFailureReportOutboxItems({ outboxDir });
    expect(remaining).toHaveLength(1);
    expect(remaining[0]?.reportId).toBe('runtime-auth-report:newer-failure');
  });
});
