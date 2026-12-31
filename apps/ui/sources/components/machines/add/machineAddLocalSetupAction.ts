import type { ActionExecutorDeps } from '@happier-dev/protocol';
import { confirmThisComputerAccountMove } from '@/components/settings/machines/localControl/thisComputerConnectionPresentation';
import { readLocalDaemonSharedState, startLocalComputerSetup } from '@/components/settings/machines/localControl/localDaemonSharedState';
import { readLocalDaemonStatusData, refreshLocalDaemonStatus, type LocalDaemonStatusData } from '@/components/settings/machines/localControl/useLocalDaemonControl';
import { buildLocalMachineSetupSystemTaskSpec } from '@/components/systemTasks/buildLocalMachineSetupSystemTaskSpec';
import { getSystemTasksRunner } from '@/components/systemTasks/systemTasksRuntime';
import type { SystemTaskRunner } from '@/components/systemTasks/types';
import { formatAccountDisplayName } from '@/sync/domains/account/formatAccountDisplayName';
import { resolveThisComputerConnection } from '@/sync/domains/server/relayDrift/thisComputerConnection';
import { areServerProfileIdentifiersEquivalent, getActiveServerSnapshot, getServerProfileById } from '@/sync/domains/server/serverProfiles';
import { resolveSetupSurfacePolicy } from '@/sync/domains/server/setup/setupSurfacePolicy';
import { resolveWebappUrlFromServerUrl } from '@/sync/domains/server/url/resolveWebappUrlFromServerUrl';
import { areAccountSettingsScopesEqual } from '@/sync/domains/settings/scope/accountSettingsScope';
import { storage } from '@/sync/domains/state/storageStore';
import { readMachineAddFlowDraft, updateMachineAddFlowDraft } from './machineAddFlowStore';
import { beginMachineAddWatch, hasRunningMachineAddTask, startMachineAddTask } from './machineAddTaskLifetime';

export function createMachineAddLocalSetupAction(runnerOverride?: SystemTaskRunner): NonNullable<ActionExecutorDeps['machineAddLocalStart']> {
    return async (input, context) => {
        const fail = (errorCode: string) => ({ ok: false as const, errorCode, error: errorCode });
        const active = getActiveServerSnapshot();
        const state = storage.getState();
        const scope = state.settingsScope;
        const serverId = active.serverId;
        if (!scope?.accountId || !areServerProfileIdentifiersEquivalent(input.serverId, serverId)
            || !areServerProfileIdentifiersEquivalent(scope.serverId, serverId)) return fail('active_home_required');
        if (context.serverId && !areServerProfileIdentifiersEquivalent(context.serverId, serverId)) return fail('server_scope_mismatch');
        if ((context.expectedAccountId && context.expectedAccountId !== scope.accountId)
            || (context.runtimeAccountId && context.runtimeAccountId !== scope.accountId)) return fail('action_account_scope_changed');
        const profile = getServerProfileById(serverId);
        if (!profile) return fail('target_unavailable');
        const enrollment = input.reconsiderCli !== true;
        const runner = runnerOverride ?? (enrollment ? readMachineAddFlowDraft().thisComputerTask?.runner : undefined) ?? getSystemTasksRunner();
        if (!resolveSetupSurfacePolicy().machine.allowLocalMachineSetup || (runner.mode !== 'tauri' && runner.mode !== 'dev')) {
            return fail('machine_enroll_unavailable');
        }
        if (enrollment && hasRunningMachineAddTask()) return fail('machine_enroll_in_progress');

        const approval = { expectedRelayUrl: profile.serverUrl, serverId, expectedAccountId: scope.accountId };
        const scopeIsCurrent = () => !context.signal?.aborted && getActiveServerSnapshot().generation === active.generation
            && areAccountSettingsScopesEqual(storage.getState().settingsScope, scope);
        let failure = 'cancelled';
        const start = async (ownsDraft: () => boolean) => {
            const isCurrent = () => ownsDraft() && scopeIsCurrent();
            if (!isCurrent()) return null;
            if (!readLocalDaemonSharedState<LocalDaemonStatusData>(runner).status) {
                try { await refreshLocalDaemonStatus(runner, { signal: context.signal, isCurrent }); }
                catch {
                    if (isCurrent()) failure = 'local_service_status_unavailable';
                    return null;
                }
            }
            if (!isCurrent()) return null;
            const daemon = readLocalDaemonSharedState<LocalDaemonStatusData>(runner).status;
            if (!daemon) { failure = 'local_service_status_unavailable'; return null; }
            const connection = resolveThisComputerConnection({ daemon, activeRelayUrl: profile.serverUrl,
                activeLocalRelayUrl: active.activeLocalRelayUrl, appAccountId: scope.accountId,
                appAccountLabel: state.profile ? formatAccountDisplayName(state.profile) : null });
            if (!await confirmThisComputerAccountMove(connection) || !isCurrent()) return null;
            if (enrollment) beginMachineAddWatch(serverId, 'thisComputer');
            const taskId = await startLocalComputerSetup(runner, buildLocalMachineSetupSystemTaskSpec({
                activeRelayUrl: profile.serverUrl, activeWebappUrl: resolveWebappUrlFromServerUrl(profile.serverUrl),
                activeLocalRelayUrl: active.activeLocalRelayUrl, activeServerIdentityId: profile.serverIdentityId,
                activeAccountId: scope.accountId, installService: true, startService: true, verifyService: true,
                reconsiderCli: input.reconsiderCli,
            }), approval, readLocalDaemonStatusData);
            if (!taskId) failure = 'machine_enroll_not_started';
            return taskId;
        };
        if (enrollment) {
            updateMachineAddFlowDraft(draft => ({ ...draft, serverId, path: 'thisComputer', creating: false }));
        }
        const taskId = enrollment ? await startMachineAddTask('thisComputer', runner, start) : await start(() => true);
        return taskId ? { taskId } : fail(failure);
    };
}
