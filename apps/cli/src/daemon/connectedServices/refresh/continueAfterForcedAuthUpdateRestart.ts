import type { SessionContinuationResumePromptModeV1 } from '@happier-dev/protocol';

import type { RestartSessionRunnerCompletion } from '@/daemon/plannedRunnerRestart/restartSessionRunnerOnCurrentRuntime';
import type { ConnectedServiceContinuationInterruption } from '../continuation/createConnectedServiceContinuationMessageDispatcher';
import type { ConnectedServiceDaemonRestartTrigger } from '../sessionAuthSwitch/requestConnectedServiceSessionRestartSignal';

export type ForcedAuthUpdateRestartContinuationResult = Readonly<{
  status: 'skipped_not_interrupted' | 'skipped_respawn_failed' | 'dispatched';
  attemptId?: string;
  interruptedOriginId?: string;
}>;

/**
 * Dispatches a single deterministic continuation prompt after a forced credential-refresh or
 * reconnect-propagation restart interrupts an in-flight turn and the replacement runner respawns.
 *
 * Idle restarts and clean turn-boundary restarts never dispatch a continuation.
 * Uses `forced_turn_cancelled` + `continuation_if_no_queued_user_input` (via the canonical
 * continuation dispatcher) so the already-accepted original prompt is never duplicated and any
 * newer queued user input suppresses the continuation cleanly.
 */
export async function continueAfterForcedAuthUpdateRestart(input: Readonly<{
  sessionId: string;
  previousPid: number;
  trigger: ConnectedServiceDaemonRestartTrigger;
  interruptedLiveTurn: boolean;
  interruptedOriginId: string | null;
  completion: RestartSessionRunnerCompletion | undefined;
  resolveResumePromptMode: () => Promise<SessionContinuationResumePromptModeV1>;
  readCustomResumePrompt: () => string | null;
  enqueueContinuation: (params: Readonly<{
    sessionId: string;
    attemptId: string;
    interruptedOriginId: string;
    interruption: ConnectedServiceContinuationInterruption;
    resumePromptMode: SessionContinuationResumePromptModeV1;
    customResumePrompt: string | null;
  }>) => Promise<unknown>;
  logDebug?: (message: string, payload?: unknown) => void;
  logWarn?: (message: string, payload?: unknown) => void;
}>): Promise<ForcedAuthUpdateRestartContinuationResult> {
  const sessionId = String(input.sessionId ?? '').trim();
  if (!sessionId || !input.interruptedLiveTurn) {
    return { status: 'skipped_not_interrupted' };
  }
  if (!input.completion?.ok) {
    input.logDebug?.('[DAEMON RUN] Skipping forced auth-update restart continuation because respawn did not complete', {
      sessionId,
      previousPid: input.previousPid,
      trigger: input.trigger,
      completionStatus: input.completion?.status ?? 'missing',
    });
    return { status: 'skipped_respawn_failed' };
  }

  const attemptId = `forced-restart:${input.trigger}:${input.previousPid}`;
  const interruptedOriginId = input.interruptedOriginId?.trim() || `forced-restart-pid:${input.previousPid}`;
  try {
    const resumePromptMode = await input.resolveResumePromptMode();
    const customResumePrompt = input.readCustomResumePrompt();
    await input.enqueueContinuation({
      sessionId,
      attemptId,
      interruptedOriginId,
      interruption: 'forced_turn_cancelled',
      resumePromptMode,
      customResumePrompt,
    });
    input.logDebug?.('[DAEMON RUN] Enqueued continuation after forced auth-update restart interrupted live turn', {
      sessionId,
      previousPid: input.previousPid,
      trigger: input.trigger,
      attemptId,
      interruptedOriginId,
      resumePromptMode,
    });
    return {
      status: 'dispatched',
      attemptId,
      interruptedOriginId,
    };
  } catch (error) {
    input.logWarn?.('[DAEMON RUN] Failed to enqueue continuation after forced auth-update restart', {
      sessionId,
      previousPid: input.previousPid,
      trigger: input.trigger,
      attemptId,
      error: error instanceof Error ? error.message : String(error),
    });
    throw error;
  }
}
