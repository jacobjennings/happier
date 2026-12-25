import type { SessionContinuationResumePromptModeV1 } from '@happier-dev/protocol';

import type { RestartSessionRunnerCompletion } from '@/daemon/plannedRunnerRestart/restartSessionRunnerOnCurrentRuntime';
import type {
  ConnectedServiceContinuationEnqueueResult,
  ConnectedServiceContinuationInterruption,
} from '../continuation/createConnectedServiceContinuationMessageDispatcher';
import type { ConnectedServiceDaemonRestartTrigger } from '../sessionAuthSwitch/requestConnectedServiceSessionRestartSignal';

export type ForcedAuthUpdateRestartContinuationResult = Readonly<{
  status:
    | 'skipped_not_interrupted'
    | 'skipped_respawn_failed'
    | 'skipped_disabled'
    | 'suppressed_newer_user_input'
    | 'enqueued';
  attemptId?: string;
  interruptedOriginId?: string;
  localId?: string;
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
  }>) => Promise<ConnectedServiceContinuationEnqueueResult>;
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
    const outcome = await input.enqueueContinuation({
      sessionId,
      attemptId,
      interruptedOriginId,
      interruption: 'forced_turn_cancelled',
      resumePromptMode,
      customResumePrompt,
    });
    const logPayload = {
      sessionId,
      previousPid: input.previousPid,
      trigger: input.trigger,
      attemptId,
      interruptedOriginId,
      resumePromptMode,
      outcome: outcome.status,
    };
    if (outcome.status === 'enqueued') {
      input.logDebug?.('[DAEMON RUN] Enqueued continuation after forced auth-update restart interrupted live turn', {
        ...logPayload,
        localId: outcome.localId,
      });
      return {
        status: 'enqueued',
        attemptId,
        interruptedOriginId,
        localId: outcome.localId,
      };
    }
    if (outcome.status === 'suppressed_newer_user_input') {
      input.logDebug?.('[DAEMON RUN] Suppressed continuation after forced auth-update restart due to newer user input', logPayload);
      return {
        status: 'suppressed_newer_user_input',
        attemptId,
        interruptedOriginId,
      };
    }
    if (outcome.status === 'disabled') {
      input.logDebug?.('[DAEMON RUN] Skipped continuation after forced auth-update restart because continuation is disabled', logPayload);
      return {
        status: 'skipped_disabled',
        attemptId,
        interruptedOriginId,
      };
    }
    input.logDebug?.('[DAEMON RUN] Skipped continuation after forced auth-update restart because turn was not interrupted', logPayload);
    return {
      status: 'skipped_not_interrupted',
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
