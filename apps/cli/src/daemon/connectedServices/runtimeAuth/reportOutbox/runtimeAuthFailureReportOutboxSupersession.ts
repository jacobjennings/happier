export type RuntimeAuthFailureReportOutboxSupersessionEvent =
  | Readonly<{
    kind: 'turn_lifecycle';
    event: 'prompt_or_steer' | 'task_started' | 'assistant_message_end' | 'turn_cancelled';
    // REV-1: how the turn terminated (only meaningful for `assistant_message_end`,
    // which failTurn/turn_failed markers emit too). Absent on legacy producers.
    terminalStatus?: 'completed' | 'failed';
    /** Original daemon observation timestamp used to avoid clearing newer reports. */
    observedAtMs?: number;
    shouldRemove?: () => boolean;
  }>
  | Readonly<{
    kind: 'manual_session_supersession';
    reason: 'stop' | 'switch' | 'restart' | 'newer_input';
    observedAtMs?: number;
  }>;

export type RemoveRuntimeAuthFailureReportOutboxItemsForSessionOptions = Readonly<{
  updatedBeforeMs?: number;
  shouldRemove?: () => boolean;
}>;

export function shouldClearRuntimeAuthFailureReportOutboxForSupersession(
  event: RuntimeAuthFailureReportOutboxSupersessionEvent,
): boolean {
  if (event.kind === 'manual_session_supersession') return true;
  return event.event === 'turn_cancelled' || event.event === 'prompt_or_steer';
}

export async function clearRuntimeAuthFailureReportOutboxForSupersession(input: Readonly<{
  sessionId: string;
  event: RuntimeAuthFailureReportOutboxSupersessionEvent;
  removeForSession: (
    sessionId: string,
    options?: RemoveRuntimeAuthFailureReportOutboxItemsForSessionOptions,
  ) => Promise<void> | void;
}>): Promise<void> {
  if (!shouldClearRuntimeAuthFailureReportOutboxForSupersession(input.event)) return;
  const observedAtMs = typeof input.event.observedAtMs === 'number' && Number.isFinite(input.event.observedAtMs)
    ? Math.max(0, Math.trunc(input.event.observedAtMs))
    : undefined;
  const shouldRemove = input.event.kind === 'turn_lifecycle' ? input.event.shouldRemove : undefined;
  if (observedAtMs !== undefined || shouldRemove) {
    await input.removeForSession(input.sessionId, {
      ...(observedAtMs !== undefined ? { updatedBeforeMs: observedAtMs } : {}),
      ...(shouldRemove ? { shouldRemove } : {}),
    });
    return;
  }
  await input.removeForSession(input.sessionId);
}
