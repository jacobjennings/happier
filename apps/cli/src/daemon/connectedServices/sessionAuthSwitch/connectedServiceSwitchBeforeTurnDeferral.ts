import type {
  ConnectedServiceSwitchDeferralCompletionOutcome,
  ConnectedServiceSwitchDeferralQueue,
  ConnectedServiceSwitchTarget,
} from './connectedServiceSwitchDeferralQueue';

export type ConnectedServiceBeforeTurnDeferredSwitchResult = Readonly<{
  status: 'deferred';
  policy: 'defer_until_turn_boundary';
  reason: 'turn_in_flight';
}>;

export async function requestConnectedServiceSwitchBeforeTurnWithDeferral<T>(input: Readonly<{
  deferralQueue: ConnectedServiceSwitchDeferralQueue;
  sessionId: string;
  source: 'manual' | 'automatic';
  policy: 'defer_until_turn_boundary';
  target: ConnectedServiceSwitchTarget;
  runSwitch: () => Promise<T>;
  resolveCompletionOutcome?: (result: T) => ConnectedServiceSwitchDeferralCompletionOutcome;
  onDeferredSwitchFailure?: (error: unknown) => void;
}>): Promise<T | ConnectedServiceBeforeTurnDeferredSwitchResult> {
  if (!input.deferralQueue.isTurnInFlight(input.sessionId)) {
    return await input.runSwitch();
  }

  let deferredOutcome: ConnectedServiceSwitchDeferralCompletionOutcome = 'proceeded';
  void input.deferralQueue.requestSwitch({
    sessionId: input.sessionId,
    source: input.source,
    policy: input.policy,
    target: input.target,
    runSwitch: async () => {
      const result = await input.runSwitch();
      deferredOutcome = input.resolveCompletionOutcome?.(result) ?? 'proceeded';
    },
    resolveCompletionOutcome: () => deferredOutcome,
  }).catch((error) => {
    input.onDeferredSwitchFailure?.(error);
  });

  return {
    status: 'deferred',
    policy: input.policy,
    reason: 'turn_in_flight',
  };
}
