import { describe, expect, it, vi } from 'vitest';

import { SESSION_RPC_METHODS } from '@happier-dev/protocol/rpc/methods';
import { resolveConnectedServiceSwitchDeferralCompletionKind } from '@happier-dev/protocol/sessions/messages/transcriptRawRecordV1';

import { createSessionRunnerRestartAdmission, prepareSessionRunnerRestartAdmission } from '@/agent/runtime/session/input/sessionProviderInputAdmissionRpc';
import { RpcHandlerManager } from '@/api/rpc/RpcHandlerManager';
import type { StoredCredentials } from '@/persistence';

import { createConnectedServiceContinuationMessageDispatcher } from '../connectedServices/continuation/createConnectedServiceContinuationMessageDispatcher';
import { resolveConnectedServiceContinuationInterruptionForSwitch } from '../connectedServices/continuation/switchRecovery';
import { commitConnectedServiceAccountSwitchSessionEvent } from '../connectedServices/runtimeAuth/commitConnectedServiceAccountSwitchSessionEvent';
import { createConnectedServiceSwitchDeferralQueue } from '../connectedServices/sessionAuthSwitch/connectedServiceSwitchDeferralQueue';
import { requestConnectedServiceSessionRestartSignal } from '../connectedServices/sessionAuthSwitch/requestConnectedServiceSessionRestartSignal';
import { adoptTrackedSessionRunnerIdentity } from '../sessions/sessionReportCorrelation';
import type { TrackedSession } from '../types';
import { requestPlannedRunnerRestart, type RequestPlannedRunnerRestartParams } from './requestPlannedRunnerRestart';
import type { RestartSessionRunnerCompletion } from './restartSessionRunnerOnCurrentRuntime';
import { createVersionRuntimeRefreshAttemptHandoff } from './versionRuntimeRefreshAttemptHandoff';

describe('requestPlannedRunnerRestart missing-runner disposition on 0.3', () => {
  const credentials = {
    token: 'token',
    encryption: { type: 'legacy' as const, secret: new Uint8Array(32).fill(1) },
  } satisfies StoredCredentials;

  it('retires and respawns a missing runner without interruption or continuation while keeping live-signal interruption on 0.3', async () => {
    type SignalScenarioMode = 'missing_before_signal' | 'delivered_live_signal';
    type CompletionAdmissionMode = 'persisted' | 'admission_failed' | 'admission_timed_out';

    const runScenario = async (
      mode: SignalScenarioMode,
      options?: Readonly<{
        disableDeferral?: boolean;
        completionAdmission?: CompletionAdmissionMode;
        stagedAdmissionOnly?: boolean;
      }>,
    ) => {
      vi.useFakeTimers();
      const disableDeferral = options?.disableDeferral === true;
      const completionAdmission = options?.completionAdmission ?? 'persisted';
      const stagedAdmissionOnly = options?.stagedAdmissionOnly === true;
      const launcherPid = process.pid === 4242 ? 4244 : 4242;
      const runnerPid = process.pid;
      const replacementPid = launcherPid + 1;
      const tracked = {
        pid: launcherPid,
        happySessionId: 'sess-1',
        startedBy: 'daemon',
        processCommandHash: 'hash-1',
        processStartTimeMs: 12_345,
        spawnOptions: { directory: '/repo', resume: 'vendor-1' },
      } as TrackedSession;
      adoptTrackedSessionRunnerIdentity(tracked, {
        pid: runnerPid,
        processStartTimeMs: 20_000,
        processCommandHash: 'child-hash',
      });
      const restartRequestedPids = new Set<number>();
      const pidToTrackedSession = new Map<number, TrackedSession>([[tracked.pid, tracked]]);
      const handoff = createVersionRuntimeRefreshAttemptHandoff<RestartSessionRunnerCompletion>({
        timeoutMs: 60_000,
        timeoutCompletion: { ok: false, status: 'partial_failure' },
        supersededCompletion: { ok: false, status: 'partial_failure', diagnostics: { reason: 'superseded' } },
        cancelledCompletion: { ok: false, status: 'partial_failure', diagnostics: { reason: 'cancelled' } },
      });
      const rpc = new RpcHandlerManager({ scopePrefix: 'session', encryptionMode: 'plain', logger: () => {} });
      rpc.registerHandler(SESSION_RPC_METHODS.EXECUTION_RUN_START, async () => ({ admitted: true }));
      const admission = createSessionRunnerRestartAdmission(() => rpc);
      const stagedEvents: Array<{ eventId: string; data: Record<string, unknown> }> = [];
      const mutationCustody = {
        stageTranscriptEvent: vi.fn(async (input: { eventId: string; data: Record<string, unknown> }) => {
          stagedEvents.push({ eventId: input.eventId, data: input.data });
          if (input.data.type === 'connected-service-account-switch-deferral-completed') {
            if (completionAdmission === 'admission_failed') throw new Error('transcript unavailable');
            if (completionAdmission === 'admission_timed_out') await new Promise<void>(() => {});
          }
          return { persisted: true as const, delivered: false };
        }),
      };
      const turnDeferralQueue = createConnectedServiceSwitchDeferralQueue({
        timeoutMs: 1_000,
        disableDeferral,
        emitSessionEvent: async (sessionId, event) => {
          await commitConnectedServiceAccountSwitchSessionEvent({
            mutationCustody,
            sessionId,
            event,
          });
        },
      });
      const sendMessage = vi.fn(async (input: Readonly<{ localId?: string }>) => ({
        ok: true as const,
        sessionId: 'sess-1',
        localId: input.localId ?? 'missing',
        waited: false,
        admissionResult: { status: 'accepted' as const, localId: input.localId ?? 'missing' },
      }));
      const dispatcher = createConnectedServiceContinuationMessageDispatcher({
        credentials,
        sendMessage: sendMessage as typeof import('@/session/services/sendSessionMessage').sendSessionMessage,
      });

      const identityProbePids: number[] = [];
      const killCalls: Array<[number, string | number | undefined]> = [];
      const diagnosticStatuses: string[] = [];
      let prepareSignalCalls = 0;
      const observedPrepareSignals: AbortSignal[] = [];
      let canSignalCalls = 0;
      let reservationPreservedBeforeRespawn = false;
      let observeProcessMissingCalls = 0;
      let observeRunnerRetirementCalls = 0;

      const retireAndRespawn = () => {
        reservationPreservedBeforeRespawn = restartRequestedPids.has(tracked.pid);
        pidToTrackedSession.delete(tracked.pid);
        restartRequestedPids.delete(tracked.pid);
        void turnDeferralQueue.cancelSession('sess-1', 'session_restarting');
        handoff.settle('sess-1', tracked.pid, { ok: true, next: { pid: replacementPid } });
      };

      const kill = vi.spyOn(process, 'kill').mockImplementation((pid, sig) => {
        killCalls.push([pid, sig]);
        if (mode === 'missing_before_signal') {
          const error = Object.assign(new Error('kill ESRCH'), { code: 'ESRCH' });
          throw error;
        }
        // Delivered SIGTERM during live turn: runner emits turn_cancelled before retiring.
        turnDeferralQueue.recordTurnLifecycleEvent({
          sessionId: 'sess-1',
          event: 'turn_cancelled',
          turnId: `turn-${mode}`,
        });
        return true;
      });

      try {
        if (stagedAdmissionOnly) {
          expect(turnDeferralQueue.stageDaemonServiceTurnAdmission({
            sessionId: 'sess-1',
            turnId: `turn-${mode}-staged`,
          })).not.toBeNull();
        } else {
          turnDeferralQueue.recordTurnLifecycleEvent({
            sessionId: 'sess-1',
            event: 'task_started',
            turnId: `turn-${mode}`,
          });
        }

        const target = { sessionId: 'sess-1', previousPid: tracked.pid, tracked };
        const params: RequestPlannedRunnerRestartParams = {
          sessionId: 'sess-1',
          tracked,
          restartRequestedPids,
          pidToTrackedSession,
          completion: {
            hasPending: () => handoff.has('sess-1', tracked.pid),
            join: () => handoff.join(target),
            create: () => handoff.create(target),
          },
          prepareSignal: (signal) => {
            prepareSignalCalls += 1;
            observedPrepareSignals.push(signal);
            return prepareSessionRunnerRestartAdmission({
              expectedPid: tracked.sessionRunnerPid ?? tracked.pid,
              signal,
              callRpc: (request, rpcSignal) => admission(request, rpcSignal),
            });
          },
          canSignal: async (signal) => {
            canSignalCalls += 1;
            return !signal.aborted;
          },
          isProcessSafeToSignal: async (probe) => {
            identityProbePids.push(probe.pid);
            return true;
          },
          observeProcessMissing: () => {
            observeProcessMissingCalls += 1;
            retireAndRespawn();
          },
          observeRunnerRetirement: () => {
            observeRunnerRetirementCalls += 1;
            if (mode === 'delivered_live_signal') {
              retireAndRespawn();
            }
            return true;
          },
          requestSignal: (input) => requestConnectedServiceSessionRestartSignal({
            pid: tracked.pid,
            delayMs: 0,
            preferProcessGroup: true,
            shouldSignal: input.shouldSignal,
            onSignalFailure: input.onSignalFailure,
            onProcessAlreadyMissing: input.onProcessAlreadyMissing,
            restartDiagnostic: {
              trigger: 'manual_switch',
              sessionId: 'sess-1',
              serviceId: 'openai-codex',
              profileId: 'next',
              groupId: 'main',
              generation: 2,
            },
            recordRestartDiagnostic: (record) => {
              diagnosticStatuses.push(record.status);
            },
          }),
          deferral: {
            kind: 'connected_service_switch',
            source: 'manual',
            policy: 'defer_until_turn_boundary',
            target: { serviceId: 'openai-codex', profileId: 'next', groupId: 'main', generation: 2 },
            turnDeferralQueue,
          },
        };

        const first = requestPlannedRunnerRestart(params);
        const coalesced = disableDeferral ? null : requestPlannedRunnerRestart(params);
        if (!disableDeferral) {
          await vi.advanceTimersByTimeAsync(completionAdmission === 'admission_timed_out' ? 2_000 : 1_000);
        }
        const primaryResult = await first;
        const coalescedResult = coalesced ? await coalesced : null;
        await Promise.resolve();
        const turnState = turnDeferralQueue.getTurnLifecycleState('sess-1');
        const completionEvents = stagedEvents.filter(
          (entry) => entry.data.type === 'connected-service-account-switch-deferral-completed',
        );
        const interruption = resolveConnectedServiceContinuationInterruptionForSwitch({
          sessionId: 'sess-1',
          action: 'restart_requested',
          turnDeferralQueue,
        });
        const continuation = await dispatcher.enqueueInterruptedOriginContinuation({
          sessionId: 'sess-1',
          attemptId: `attempt-${mode}-${disableDeferral ? 'imm' : stagedAdmissionOnly ? 'staged' : completionAdmission}`,
          interruptedOriginId: `turn-${mode}`,
          interruption,
          resumePromptMode: 'standard',
        });
        return {
          launcherPid,
          runnerPid,
          replacementPid,
          identityProbePids,
          prepareSignalCalls,
          prepareSignalAbortedAfterCompletion: observedPrepareSignals[0]?.aborted ?? false,
          canSignalCalls,
          killCalls,
          diagnosticStatuses,
          reservationPreservedBeforeRespawn,
          observeProcessMissingCalls,
          observeRunnerRetirementCalls,
          primaryResult,
          coalescedResult,
          turnState,
          completionEvents,
          interruption,
          continuation,
          sendMessageCalls: sendMessage.mock.calls.length,
        };
      } finally {
        handoff.settle('sess-1', tracked.pid, { ok: false, status: 'partial_failure' });
        kill.mockRestore();
        vi.useRealTimers();
      }
    };

    // 1. ESRCH after exact launcher+runner identity validation and abortable admission retires and respawns with no interruption or continuation
    for (const completionAdmission of ['persisted', 'admission_failed', 'admission_timed_out'] as const) {
      const missing = await runScenario('missing_before_signal', { completionAdmission });
      expect(missing.identityProbePids).toEqual([
        missing.launcherPid, missing.runnerPid,
        missing.launcherPid, missing.runnerPid,
        missing.launcherPid, missing.runnerPid,
        missing.launcherPid, missing.runnerPid,
      ]);
      expect(missing.prepareSignalCalls).toBe(1);
      expect(missing.prepareSignalAbortedAfterCompletion).toBe(true);
      expect(missing.canSignalCalls).toBe(2);
      expect(missing.killCalls).toEqual([[-missing.launcherPid, 'SIGTERM'], [missing.launcherPid, 'SIGTERM']]);
      expect(missing.diagnosticStatuses).toEqual(['requested', 'process_already_missing']);
      expect(missing.reservationPreservedBeforeRespawn).toBe(true);
      expect(missing.observeProcessMissingCalls).toBe(1);
      expect(missing.observeRunnerRetirementCalls).toBe(1);
      expect(missing.primaryResult).toEqual({ signaled: true, completion: { ok: true, next: { pid: missing.replacementPid } } });
      expect(missing.coalescedResult).toEqual({ signaled: true, completion: { ok: true, next: { pid: missing.replacementPid } } });
      expect(missing.turnState).toMatchObject({
        inFlight: false,
        forcedSwitchInterruptedLiveTurn: false,
      });
      expect(missing.completionEvents).toEqual([{
        eventId: 'connected-service-account-switch-deferral-completed:defer_until_turn_boundary:completed_at_boundary:proceeded',
        data: {
          type: 'connected-service-account-switch-deferral-completed',
          policy: 'defer_until_turn_boundary',
          reason: 'completed_at_boundary',
          outcome: 'proceeded',
        },
      }]);
      expect(resolveConnectedServiceSwitchDeferralCompletionKind({
        reason: String(missing.completionEvents[0]?.data.reason ?? ''),
        outcome: typeof missing.completionEvents[0]?.data.outcome === 'string'
          ? missing.completionEvents[0].data.outcome
          : undefined,
      })).toBe('completed');
      expect(missing.interruption).toBe('clean_boundary');
      expect(missing.continuation).toEqual({ status: 'not_interrupted' });
      expect(missing.sendMessageCalls).toBe(0);
    }

    // 2. Staged daemon-service turn admission (inFlight=false) timing out into ESRCH still reports completed_at_boundary
    const stagedMissing = await runScenario('missing_before_signal', { stagedAdmissionOnly: true });
    expect(stagedMissing.prepareSignalCalls).toBe(1);
    expect(stagedMissing.prepareSignalAbortedAfterCompletion).toBe(true);
    expect(stagedMissing.observeProcessMissingCalls).toBe(1);
    expect(stagedMissing.primaryResult).toEqual({ signaled: true, completion: { ok: true, next: { pid: stagedMissing.replacementPid } } });
    expect(stagedMissing.coalescedResult).toEqual({ signaled: true, completion: { ok: true, next: { pid: stagedMissing.replacementPid } } });
    expect(stagedMissing.completionEvents).toEqual([{
      eventId: 'connected-service-account-switch-deferral-completed:defer_until_turn_boundary:completed_at_boundary:proceeded',
      data: {
        type: 'connected-service-account-switch-deferral-completed',
        policy: 'defer_until_turn_boundary',
        reason: 'completed_at_boundary',
        outcome: 'proceeded',
      },
    }]);
    expect(resolveConnectedServiceSwitchDeferralCompletionKind({
      reason: String(stagedMissing.completionEvents[0]?.data.reason ?? ''),
      outcome: typeof stagedMissing.completionEvents[0]?.data.outcome === 'string'
        ? stagedMissing.completionEvents[0].data.outcome
        : undefined,
    })).toBe('completed');
    expect(stagedMissing.interruption).toBe('clean_boundary');
    expect(stagedMissing.continuation).toEqual({ status: 'not_interrupted' });
    expect(stagedMissing.sendMessageCalls).toBe(0);

    // 3. Immediate forced path (disableDeferral: true) also clears interruption without resurrecting inFlight
    const immediateMissing = await runScenario('missing_before_signal', { disableDeferral: true });
    expect(immediateMissing.prepareSignalCalls).toBe(1);
    expect(immediateMissing.prepareSignalAbortedAfterCompletion).toBe(true);
    expect(immediateMissing.killCalls).toEqual([[-immediateMissing.launcherPid, 'SIGTERM'], [immediateMissing.launcherPid, 'SIGTERM']]);
    expect(immediateMissing.reservationPreservedBeforeRespawn).toBe(true);
    expect(immediateMissing.observeProcessMissingCalls).toBe(1);
    expect(immediateMissing.observeRunnerRetirementCalls).toBe(1);
    expect(immediateMissing.primaryResult).toEqual({ signaled: true, completion: { ok: true, next: { pid: immediateMissing.replacementPid } } });
    expect(immediateMissing.turnState).toMatchObject({
      inFlight: false,
      forcedSwitchInterruptedLiveTurn: false,
    });
    expect(immediateMissing.completionEvents).toEqual([]);
    expect(immediateMissing.interruption).toBe('clean_boundary');
    expect(immediateMissing.continuation).toEqual({ status: 'not_interrupted' });
    expect(immediateMissing.sendMessageCalls).toBe(0);

    // 4. Delivered live-turn SIGTERM retains one interruption and one continuation through the same 0.3 owner
    const delivered = await runScenario('delivered_live_signal');
    expect(delivered.identityProbePids).toEqual([
      delivered.launcherPid, delivered.runnerPid,
      delivered.launcherPid, delivered.runnerPid,
    ]);
    expect(delivered.prepareSignalCalls).toBe(1);
    expect(delivered.prepareSignalAbortedAfterCompletion).toBe(true);
    expect(delivered.canSignalCalls).toBe(1);
    expect(delivered.killCalls).toEqual([[-delivered.launcherPid, 'SIGTERM']]);
    expect(delivered.diagnosticStatuses).toEqual(['requested']);
    expect(delivered.reservationPreservedBeforeRespawn).toBe(true);
    expect(delivered.observeProcessMissingCalls).toBe(0);
    expect(delivered.observeRunnerRetirementCalls).toBe(1);
    expect(delivered.primaryResult).toEqual({ signaled: true, completion: { ok: true, next: { pid: delivered.replacementPid } } });
    expect(delivered.coalescedResult).toEqual({ signaled: true, completion: { ok: true, next: { pid: delivered.replacementPid } } });
    expect(delivered.turnState).toMatchObject({
      inFlight: false,
      forcedSwitchInterruptedLiveTurn: true,
    });
    expect(delivered.completionEvents).toEqual([{
      eventId: 'connected-service-account-switch-deferral-completed:defer_until_turn_boundary:aborted_after_timeout:proceeded',
      data: {
        type: 'connected-service-account-switch-deferral-completed',
        policy: 'defer_until_turn_boundary',
        reason: 'aborted_after_timeout',
        outcome: 'proceeded',
      },
    }]);
    expect(resolveConnectedServiceSwitchDeferralCompletionKind({
      reason: String(delivered.completionEvents[0]?.data.reason ?? ''),
      outcome: typeof delivered.completionEvents[0]?.data.outcome === 'string'
        ? delivered.completionEvents[0].data.outcome
        : undefined,
    })).toBe('interrupted_after_timeout');
    expect(delivered.interruption).toBe('forced_turn_cancelled');
    expect(delivered.continuation.status).toBe('enqueued');
    expect(delivered.sendMessageCalls).toBe(1);
  });
});
