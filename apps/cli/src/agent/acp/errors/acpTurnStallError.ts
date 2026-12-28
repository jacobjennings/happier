export const ACP_TURN_STALLED_ISSUE_CODE = 'acp_turn_stalled' as const;

export const ACP_RETIRE_BACKEND_PROCESS_PROP = 'retireBackendProcess' as const;

export type AcpBackendRetiringError<T extends Error = Error> = T & {
  readonly [ACP_RETIRE_BACKEND_PROCESS_PROP]: true;
};

export class AcpTurnStallError extends Error {
  readonly code = ACP_TURN_STALLED_ISSUE_CODE;
  readonly stallMs: number;
  readonly sawProviderEvents: boolean;
  readonly [ACP_RETIRE_BACKEND_PROCESS_PROP] = true;

  constructor(params: Readonly<{ agentName?: string; stallMs: number; sawProviderEvents: boolean }>) {
    const subject = params.agentName ? `ACP agent '${params.agentName}'` : 'ACP turn';
    super(
      params.sawProviderEvents
        ? `${subject} stalled after ${params.stallMs}ms without further provider events`
        : `${subject} stalled after ${params.stallMs}ms with no provider events after task_started`,
    );
    this.name = 'AcpTurnStallError';
    this.stallMs = params.stallMs;
    this.sawProviderEvents = params.sawProviderEvents;
  }
}

export function markAcpErrorRetireBackendProcess<T extends Error>(error: T): AcpBackendRetiringError<T> {
  return Object.assign(error, { [ACP_RETIRE_BACKEND_PROCESS_PROP]: true as const });
}

export function readAcpTurnStallError(error: unknown): AcpTurnStallError | null {
  const seen = new Set<object>();
  let current: unknown = error;
  for (let depth = 0; depth < 8; depth += 1) {
    if (!current || typeof current !== 'object' || seen.has(current)) return null;
    seen.add(current);
    if (current instanceof AcpTurnStallError) return current;
    current = (current as { cause?: unknown }).cause;
  }
  return null;
}

export function shouldRetireAcpBackendProcessOnFailure(error: unknown): boolean {
  const seen = new Set<object>();
  let current: unknown = error;
  for (let depth = 0; depth < 8; depth += 1) {
    if (!current || typeof current !== 'object' || seen.has(current)) return false;
    seen.add(current);
    if ((current as Record<string, unknown>)[ACP_RETIRE_BACKEND_PROCESS_PROP] === true) return true;
    current = (current as { cause?: unknown }).cause;
  }
  return false;
}
