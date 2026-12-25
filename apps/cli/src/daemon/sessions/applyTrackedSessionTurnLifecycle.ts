import { z } from 'zod/mini';

import {
  clearTrackedRunnerAgentDaemonServiceAdmission,
} from '@/daemon/agentRuntime/clearTrackedRunnerAgentDaemonServiceAdmission';
import { updateSessionMarkerActiveTurn } from '../sessionRegistry';
import type { TrackedSession } from '../types';
import type { RawSessionRecord } from '@/session/transport/http/sessionsHttp';

type TurnLifecycleEvent = 'prompt_or_steer' | 'task_started' | 'assistant_message_end' | 'turn_cancelled';

export type TrackedRunnerAgentDaemonServiceAdmission = Readonly<{
  turnId: string;
  inputId: string;
  userMessageSeq: number | null;
  userMessageSeqs: readonly number[];
}>;

export function applyTrackedRunnerAgentDaemonServiceAdmission(
  tracked: TrackedSession,
  admission: TrackedRunnerAgentDaemonServiceAdmission,
): void {
  tracked.activeTurnId = admission.turnId;
  tracked.agentRuntimeDaemonServiceAdmittedTurnId = admission.turnId;
  tracked.agentRuntimeDaemonServiceAdmittedInputId = admission.inputId;
  tracked.agentRuntimeDaemonServiceAdmittedUserMessageSeq =
    admission.userMessageSeq;
  tracked.agentRuntimeDaemonServiceAdmittedUserMessageSeqs = [
    ...admission.userMessageSeqs,
  ];
  delete tracked.reattachedInterruptedTurnId;
}

export function readRetainedDaemonServiceAdmission(
  tracked: TrackedSession,
  turnId: string | null,
): TrackedRunnerAgentDaemonServiceAdmission | undefined {
  if (
    !turnId
    || tracked.agentRuntimeDaemonServiceAdmittedTurnId !== turnId
    || !tracked.agentRuntimeDaemonServiceAdmittedInputId
    || (
      typeof tracked.agentRuntimeDaemonServiceAdmittedUserMessageSeq !== 'number'
      && tracked.agentRuntimeDaemonServiceAdmittedUserMessageSeq !== null
    )
    || !tracked.agentRuntimeDaemonServiceAdmittedUserMessageSeqs
  ) {
    return undefined;
  }
  return {
    turnId,
    inputId: tracked.agentRuntimeDaemonServiceAdmittedInputId,
    userMessageSeq: tracked.agentRuntimeDaemonServiceAdmittedUserMessageSeq,
    userMessageSeqs: tracked.agentRuntimeDaemonServiceAdmittedUserMessageSeqs,
  };
}

export const TrackedSessionTurnLifecycleResultSchema = z.strictObject({
  status: z.enum([
    'recorded',
    'ignored_missing_exact_turn',
    'ignored_session_not_found',
    'ignored_session_ambiguous',
    'ignored_turn_mismatch',
    'ignored_marker_not_updated',
  ]),
  activeTurnId: z.nullable(z.string()),
});

export type TrackedSessionTurnLifecycleResult =
  z.infer<typeof TrackedSessionTurnLifecycleResultSchema>;

export async function applyTrackedSessionTurnLifecycle(input: Readonly<{
  trackedSessions: Iterable<TrackedSession>;
  sessionId: string;
  event: TurnLifecycleEvent | 'reconcile_reattached';
  turnId?: string;
  admittedTerminalTurnId?: string;
  activeTurnIdWitness?: string | null;
  isIdleWitnessCurrent?: () => boolean;
  onStartAdmitted?: (turnId: string) => void;
  readReattachedTurnSnapshot?: (sessionId: string) => Promise<Pick<RawSessionRecord,
    'id' | 'latestTurnId' | 'latestTurnStatus'> | null>;
  updateSessionMarkerActiveTurn?: typeof updateSessionMarkerActiveTurn;
}>): Promise<TrackedSessionTurnLifecycleResult> {
  const matches = Array.from(input.trackedSessions).filter(
    (tracked) => tracked.happySessionId === input.sessionId,
  );
  if (matches.length === 0) {
    return { status: 'ignored_session_not_found', activeTurnId: null };
  }
  if (matches.length !== 1) {
    return { status: 'ignored_session_ambiguous', activeTurnId: null };
  }

  const tracked = matches[0]!;
  const currentActiveTurnId = tracked.activeTurnId ?? null;
  const reattachedInterruptedTurnId =
    tracked.reattachedInterruptedTurnId ?? null;
  const retainedActiveTurnId =
    currentActiveTurnId ?? reattachedInterruptedTurnId;
  let recoveredTerminalTurnId: string | null = null;
  if (input.event === 'reconcile_reattached') {
    if (currentActiveTurnId || !reattachedInterruptedTurnId || !input.readReattachedTurnSnapshot) {
      return { status: 'ignored_missing_exact_turn', activeTurnId: currentActiveTurnId };
    }
    const runnerPid = tracked.sessionRunnerPid ?? tracked.pid;
    const runnerStart = tracked.processStartTimeMs;
    const runnerCommandHash = tracked.processCommandHash;
    const snapshot = await input.readReattachedTurnSnapshot(input.sessionId).catch(() => null);
    if ((tracked.sessionRunnerPid ?? tracked.pid) !== runnerPid
      || tracked.processStartTimeMs !== runnerStart || tracked.processCommandHash !== runnerCommandHash
      || tracked.activeTurnId || tracked.reattachedInterruptedTurnId !== reattachedInterruptedTurnId
      || snapshot?.id !== input.sessionId || snapshot.latestTurnId !== reattachedInterruptedTurnId
      || !['waiting', 'completed', 'failed', 'cancelled'].includes(snapshot.latestTurnStatus ?? '')) {
      return { status: 'ignored_turn_mismatch', activeTurnId: tracked.activeTurnId ?? null };
    }
    recoveredTerminalTurnId = reattachedInterruptedTurnId;
  }
  const hasRunnerPromptWitness =
    input.event === 'prompt_or_steer'
    && input.activeTurnIdWitness !== undefined;
  if (hasRunnerPromptWitness) {
    const activeTurnIdWitness =
      input.activeTurnIdWitness === null
        ? null
        : input.activeTurnIdWitness.trim();
    if (
      activeTurnIdWitness !== null
      && !activeTurnIdWitness
    ) {
      return {
        status: 'ignored_missing_exact_turn',
        activeTurnId: currentActiveTurnId,
      };
    }
    if (
      activeTurnIdWitness !== null
      && retainedActiveTurnId !== activeTurnIdWitness
    ) {
      return {
        status: 'ignored_turn_mismatch',
        activeTurnId: currentActiveTurnId,
      };
    }
    if (activeTurnIdWitness === null && input.isIdleWitnessCurrent?.() === false) {
      return {
        status: 'ignored_turn_mismatch',
        activeTurnId: tracked.activeTurnId ?? null,
      };
    }
    if (activeTurnIdWitness) input.onStartAdmitted?.(activeTurnIdWitness);
    const retainedWitnessAdmission = readRetainedDaemonServiceAdmission(
      tracked,
      activeTurnIdWitness,
    );
    const markerUpdated = await (
      input.updateSessionMarkerActiveTurn
      ?? updateSessionMarkerActiveTurn
    )({
      pid: tracked.sessionRunnerPid ?? tracked.pid,
      sessionId: input.sessionId,
      activeTurnId: activeTurnIdWitness,
      ...(activeTurnIdWitness === null
        ? { expectedActiveTurnId: retainedActiveTurnId }
        : {}),
      ...(retainedWitnessAdmission
        ? {
            agentRuntimeDaemonServiceActiveAdmission:
              retainedWitnessAdmission,
          }
        : {}),
    });
    if (
      activeTurnIdWitness === null
      && (
        (tracked.activeTurnId ?? null) !== currentActiveTurnId
        || (tracked.reattachedInterruptedTurnId ?? null) !== reattachedInterruptedTurnId
        || input.isIdleWitnessCurrent?.() === false
      )
    ) {
      return {
        status: 'ignored_turn_mismatch',
        activeTurnId: tracked.activeTurnId ?? null,
      };
    }
    if (!markerUpdated) {
      return {
        status: 'ignored_marker_not_updated',
        activeTurnId: currentActiveTurnId,
      };
    }
    if (activeTurnIdWitness) {
      tracked.activeTurnId = activeTurnIdWitness;
    } else {
      delete tracked.activeTurnId;
      clearTrackedRunnerAgentDaemonServiceAdmission(tracked);
    }
    delete tracked.reattachedInterruptedTurnId;
    return {
      status: 'recorded',
      activeTurnId: activeTurnIdWitness,
    };
  }

  const turnId = recoveredTerminalTurnId ?? (typeof input.turnId === 'string' ? input.turnId.trim() : '');
  if (!turnId) {
    return { status: 'ignored_missing_exact_turn', activeTurnId: currentActiveTurnId };
  }

  const isTerminal = recoveredTerminalTurnId !== null || input.event === 'assistant_message_end' || input.event === 'turn_cancelled';
  if (
    input.event === 'task_started'
    && tracked
      .agentRuntimeDaemonServiceAdmittedTurnId
    && tracked
      .agentRuntimeDaemonServiceAdmittedTurnId
      !== turnId
  ) {
    return {
      status: 'ignored_turn_mismatch',
      activeTurnId: currentActiveTurnId,
    };
  }
  // The live turn can be ahead of its persisted marker if the start write failed.
  if (
    isTerminal
    && (input.admittedTerminalTurnId ?? retainedActiveTurnId) !== turnId
  ) {
    return { status: 'ignored_turn_mismatch', activeTurnId: currentActiveTurnId };
  }

  const nextActiveTurnId = isTerminal ? null : turnId;
  const retainedAdmission = readRetainedDaemonServiceAdmission(
    tracked,
    nextActiveTurnId,
  );
  const terminalExpectedActiveTurnId = isTerminal
    ? (
        recoveredTerminalTurnId
        ?? (
          retainedActiveTurnId === turnId
            ? turnId
            : ([retainedActiveTurnId, turnId] as const)
        )
      )
    : undefined;
  if (nextActiveTurnId) input.onStartAdmitted?.(nextActiveTurnId);
  const markerUpdated = await (input.updateSessionMarkerActiveTurn ?? updateSessionMarkerActiveTurn)({
    pid: tracked.sessionRunnerPid ?? tracked.pid,
    sessionId: input.sessionId,
    activeTurnId: nextActiveTurnId,
    ...(terminalExpectedActiveTurnId !== undefined
      ? { expectedActiveTurnId: terminalExpectedActiveTurnId }
      : {}),
    ...(retainedAdmission
      ? {
          agentRuntimeDaemonServiceActiveAdmission:
            retainedAdmission,
        }
      : {}),
  });

  if (
    isTerminal
    && (
      ((tracked.activeTurnId ?? null) !== currentActiveTurnId && tracked.activeTurnId !== turnId)
      || (tracked.reattachedInterruptedTurnId ?? null) !== reattachedInterruptedTurnId
    )
  ) {
    return { status: 'ignored_turn_mismatch', activeTurnId: tracked.activeTurnId ?? null };
  }
  if (
    input.event === 'task_started'
    && tracked.agentRuntimeDaemonServiceAdmittedTurnId
    && tracked.agentRuntimeDaemonServiceAdmittedTurnId !== turnId
  ) {
    return { status: 'ignored_turn_mismatch', activeTurnId: tracked.activeTurnId ?? null };
  }
  if (!markerUpdated) {
    return { status: 'ignored_marker_not_updated', activeTurnId: currentActiveTurnId };
  }

  if (nextActiveTurnId) {
    tracked.activeTurnId = nextActiveTurnId;
  } else {
    delete tracked.activeTurnId;
    clearTrackedRunnerAgentDaemonServiceAdmission(tracked);
  }
  delete tracked.reattachedInterruptedTurnId;
  return { status: 'recorded', activeTurnId: nextActiveTurnId };
}
