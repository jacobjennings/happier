import { getActiveAccountSettingsSnapshot } from '@/settings/accountSettings/activeAccountSettingsSnapshot';
import type { AccountSettings, ConnectedAccountServiceKey, ConnectedServiceBindingsV2, ConnectedServiceId, SessionContinuationResumePromptModeV1 } from '@happier-dev/protocol';
import { resolveRoutedUsageLimitRecoveryResumePromptMode } from '@/session/usageLimitRecoveryControls/resolveRoutedUsageLimitRecoveryResumePromptMode';
import type { TrackedSession } from "@/daemon/types";
import { updateSessionMetadataWithRetry } from '@/session/metadata/updateSessionMetadataWithRetry';
import { sendSessionMessage } from '@/session/services/sendSessionMessage';
import type { ConnectedServiceRuntimeFailureClassification } from "@/daemon/connectedServices/runtimeAuth/types";
import { createConnectedServiceSwitchDeferralQueue } from "@/daemon/connectedServices/sessionAuthSwitch/connectedServiceSwitchDeferralQueue";
import { runSelectionPostSwitchRecovery } from "@/daemon/connectedServices/sessionAuthSwitch/runSelectionPostSwitchRecovery";
import { createConnectedServiceContinuationMessageDispatcher, type ConnectedServiceContinuationInterruption } from "@/daemon/connectedServices/continuation/createConnectedServiceContinuationMessageDispatcher";
import type { ConnectedServiceSessionAuthSwitchReason } from "@/daemon/connectedServices/runtimeAuth/connectedServiceSessionAuthSwitchCore";

export async function resolveContinuationResumePromptMode(
  input: Readonly<{
    serviceId?: ConnectedAccountServiceKey;
    groupId?: string | null;
    explicit?: unknown;
    readAccountSettings?: () => unknown;
    loadGroupPolicy?: () => Promise<unknown> | unknown;
  }>,
): Promise<SessionContinuationResumePromptModeV1> {
  const readAccountSettings =
    input.readAccountSettings ??
    (() => getActiveAccountSettingsSnapshot()?.settings ?? null);
  return await resolveRoutedUsageLimitRecoveryResumePromptMode({
    explicit: input.explicit,
    accountSettings: readAccountSettings(),
    loadGroupPolicy: input.loadGroupPolicy,
  });
}

export function resolveConnectedServiceContinuationOriginId(
  input: Readonly<{
    source: 'daemon_report' | 'scheduler_retry';
    activeTurnId?: string | null;
    reportId?: string | null;
  }>,
): string | null {
  if (input.source === 'scheduler_retry') return null;
  const activeTurnId = input.activeTurnId?.trim() ?? '';
  if (activeTurnId) return activeTurnId;
  const reportId = input.reportId?.trim() ?? '';
  return reportId || null;
}

export function readContinuationCustomResumePrompt(
  settings: AccountSettings | null | undefined,
): string | null {
  return settings?.usageLimitRecoverySettingsV1?.customResumePrompt ?? null;
}

export function createConnectedServiceContinuationHandler(
  params: Readonly<{
    credentials: Parameters<
      typeof updateSessionMetadataWithRetry
    >[0]['credentials'];
    isCurrent?: () => Promise<boolean>;
    interruptedOriginId?: string | null;
    resolveInterruptedOriginId?: (
      input: Readonly<{
        sessionId: string;
        action: 'hot_applied' | 'restart_requested';
        switchReason?: ConnectedServiceSessionAuthSwitchReason;
        interruption: ConnectedServiceContinuationInterruption;
      }>,
    ) => string | null;
    resumePromptMode: SessionContinuationResumePromptModeV1;
    customResumePrompt?: string | null;
    recoveryKind?: ConnectedServiceRuntimeFailureClassification['kind'] | null;
    resolveInterruption: (
      input: Readonly<{
        sessionId: string;
        action: 'hot_applied' | 'restart_requested';
        switchReason?: ConnectedServiceSessionAuthSwitchReason;
      }>,
    ) => ConnectedServiceContinuationInterruption;
  }>,
): (input: Readonly<{
      sessionId: string;
      attemptId: string;
      action: 'hot_applied' | 'restart_requested';
      switchReason?: ConnectedServiceSessionAuthSwitchReason;
    }>) => Promise<void> {
  const continuationMessageDispatcher =
    createConnectedServiceContinuationMessageDispatcher({
      credentials: params.credentials,
      sendMessage: async (...args: Parameters<typeof sendSessionMessage>) => {
        if (params.isCurrent && !(await params.isCurrent()))
          throw new Error('requester_session_not_current');
        return await sendSessionMessage(...args);
      },
    });
  return async (
    input: Readonly<{
      sessionId: string;
      attemptId: string;
      action: 'hot_applied' | 'restart_requested';
      switchReason?: ConnectedServiceSessionAuthSwitchReason;
    }>,
  ) => {
    const interruption = params.resolveInterruption({
      sessionId: input.sessionId,
      action: input.action,
      switchReason: input.switchReason,
    });
    const interruptedOriginId = (
      params.resolveInterruptedOriginId
        ? params.resolveInterruptedOriginId({
            sessionId: input.sessionId,
            action: input.action,
            switchReason: input.switchReason,
            interruption,
          })
        : params.interruptedOriginId
    )?.trim() ?? '';
    if (!interruptedOriginId) return;
    await continuationMessageDispatcher.enqueueInterruptedOriginContinuation({
      sessionId: input.sessionId,
      attemptId: input.attemptId,
      interruptedOriginId,
      interruption,
      resumePromptMode: params.resumePromptMode,
      customResumePrompt: params.customResumePrompt,
      recoveryKind: params.recoveryKind,
    });
  };
}

export function createSelectionPostSwitchRecoveryHandler(): (input: Readonly<{
      tracked: TrackedSession;
      sessionId: string;
      normalizedBindings: ConnectedServiceBindingsV2;
      serviceIds: ReadonlySet<ConnectedServiceId>;
      action: 'hot_applied' | 'restart_requested';
      runtimeAuthSelectionsByServiceId?: ReadonlyMap<
        ConnectedServiceId,
        unknown
      >;
    }>) => ReturnType<typeof runSelectionPostSwitchRecovery> {
  return async (
    input: Readonly<{
      tracked: TrackedSession;
      sessionId: string;
      normalizedBindings: ConnectedServiceBindingsV2;
      serviceIds: ReadonlySet<ConnectedServiceId>;
      action: 'hot_applied' | 'restart_requested';
      runtimeAuthSelectionsByServiceId?: ReadonlyMap<
        ConnectedServiceId,
        unknown
      >;
    }>,
  ) => {
    return await runSelectionPostSwitchRecovery({
      ...input,
      runtimeAuthSelectionsByServiceId: input.runtimeAuthSelectionsByServiceId,
    });
  };
}

export function resolveConnectedServiceContinuationInterruptionForSwitch(
  input: Readonly<{
    sessionId: string;
    interruptedSessionId?: string | null;
    action: 'hot_applied' | 'restart_requested';
    switchReason?: ConnectedServiceSessionAuthSwitchReason;
    groupSwitchTriggerReason?: string | null;
    failureDriven?: boolean;
    turnDeferralQueue: ReturnType<
      typeof createConnectedServiceSwitchDeferralQueue
    >;
  }>,
): ConnectedServiceContinuationInterruption {
  if (
    input.interruptedSessionId &&
    input.sessionId !== input.interruptedSessionId
  ) {
    return 'none';
  }
  if (
    input.interruptedSessionId === input.sessionId &&
    (input.failureDriven === true ||
      input.groupSwitchTriggerReason === 'usage_limit' ||
      input.groupSwitchTriggerReason === 'auth_expired' ||
      input.groupSwitchTriggerReason === 'refresh_failed')
  ) {
    return 'provider_failed_turn';
  }
  if (
    input.action === 'hot_applied' ||
    input.switchReason === 'pre_turn_group_policy'
  ) {
    return 'none';
  }
  return input.turnDeferralQueue.getTurnLifecycleState(input.sessionId)
    .forcedSwitchInterruptedLiveTurn
    ? 'forced_turn_cancelled'
    : 'clean_boundary';
}

export function resolveConnectedServiceContinuationOriginForSwitch(
  input: Readonly<{
    sessionId: string;
    interruption: ConnectedServiceContinuationInterruption;
    explicitOriginId?: string | null;
    fallbackPid?: number | null;
    turnDeferralQueue: ReturnType<
      typeof createConnectedServiceSwitchDeferralQueue
    >;
  }>,
): string | null {
  if (
    input.interruption === 'none' ||
    input.interruption === 'clean_boundary'
  ) {
    return null;
  }
  if (input.interruption === 'forced_turn_cancelled') {
    const queueOriginId =
      input.turnDeferralQueue
        .getForcedInterruptedTurnOriginId(input.sessionId)
        ?.trim() ?? '';
    if (queueOriginId) return queueOriginId;
    // An ID-less live turn interrupted at signal admission must stay unknown rather than
    // borrowing an older persisted marker; fall back to the interrupted runner PID so one
    // deterministic continuation is still enqueued.
    if (
      typeof input.fallbackPid === 'number' &&
      Number.isInteger(input.fallbackPid) &&
      input.fallbackPid > 0
    ) {
      return `forced-restart-pid:${input.fallbackPid}`;
    }
    return null;
  }
  const explicitOriginId = input.explicitOriginId?.trim() ?? '';
  if (explicitOriginId) return explicitOriginId;
  const activeTurnId =
    input.turnDeferralQueue.getActiveTurnId(input.sessionId)?.trim() ?? '';
  return activeTurnId || null;
}
