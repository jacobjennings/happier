import type { InteractiveSystemTaskContext } from '@happier-dev/cli-common/systemTasks/interactiveTaskKinds';
import { MachineSudoPasswordPromptV1Schema } from '@happier-dev/protocol';
import { assertMachineSystemTaskResponseCurrent } from '@/capabilities/service';
import { getLiveSystemTasksRunnerAdapter } from '@/capabilities/systemTasks/liveSystemTasksRunner';
import type { ActionExecutorDeps, MachineRebootResultV1 } from '@happier-dev/protocol/actions';
import { doesMachineRpcTargetMatchAdmission } from '@/api/machine/machineRpcAuthorization';
import type { HostActionOperationRuntime } from '@/daemon/actionOperations/createHostActionOperationRuntime';
import { MachineNativeEffectAdmissionError, type MachineNativeEffectAdmission } from '@/daemon/local/services/launch/machineNativeEffectAdmission';
import { runElevatedMachineReboot, type MachineElevationDependencies } from '@/machines/adminAccess/runElevatedEffect';
import type { RpcActionExecutorContext } from '@/rpc/handlers/_actionDispatchAdapter';
import { isServerProfileHomeIdentity } from '@/server/serverProfiles';
import type { DaemonAdmissionDrain } from './admissionDrain';
import { readMachineMaintenanceBlockers, type ManagedActivityInventory } from './managedActivity';

export type MachineRebootTarget = Readonly<{
    serverId: string;
    machineId: string;
    installationId: string;
    custodianAccountId: string;
}>;

export type MachineRebootRuntime = Readonly<{
    target: () => MachineRebootTarget | null;
    admissionDrain: DaemonAdmissionDrain;
    inventory: Pick<ManagedActivityInventory, 'read'>;
    nativeAdmission: MachineNativeEffectAdmission;
    readBootedAt: () => number | null;
    operations: HostActionOperationRuntime;
    captureElevation: (target: MachineRebootTarget) => Omit<MachineElevationDependencies, 'verifyCurrent' | 'prompt' | 'emit'>;
}>;

function readAdministratorUsername(data: unknown): string {
    return data && typeof data === 'object' && 'administratorUsername' in data && typeof data.administratorUsername === 'string'
        ? data.administratorUsername : '';
}

const failure = (errorCode: string) => ({ ok: false as const, errorCode, error: errorCode });
const unavailable = (reason: Extract<MachineRebootResultV1, { kind: 'unavailable' }>['reason']) =>
    ({ ok: false as const, errorCode: reason, error: reason, details: { kind: 'unavailable' as const, reason } });

/** Runs only as the effect of the reviewed Action on its receiving installation. */
export function createMachineRebootAction(runtime: MachineRebootRuntime): NonNullable<ActionExecutorDeps['machineReboot']> {
    return async ({ input, context }) => {
        const ingress: RpcActionExecutorContext = context;
        const admission = ingress.machineAdmission;
        const target = runtime.target();
        if (!admission) return failure('machine_admission_required');
        if (!target) return unavailable('admission_unavailable');
        const targetCurrent = () => {
            const current = runtime.target();
            return current?.serverId === target.serverId
                && current.installationId === input.expectedInstallationId
                && doesMachineRpcTargetMatchAdmission(input, admission, current);
        };
        if (!targetCurrent() || !await isServerProfileHomeIdentity(target.serverId, input.serverId)) return failure('plan_changed');

        const accepted = context.operationAcceptance;
        const owner = context.operationOwnerUpdate;
        const scope = { accountId: admission.actorAccountId, machineId: target.machineId };
        if (!accepted || accepted.actionId !== 'machines.reboot' || !owner) return unavailable('admission_unavailable');
        const { operationId } = accepted;
        const signal = context.signal;
        const { admissionDrain: drain, nativeAdmission, operations } = runtime;
        const lifecycleRefusal = () => drain.isFinalShutdown() ? 'daemon_shutting_down' : 'daemon_draining';
        if (drain.isQuiescing()) return unavailable(lifecycleRefusal());
        const release = drain.beginMaintenanceDrain();
        let possiblyDispatched = false;
        let custodyUnavailable = false;
        const remainsCurrent = async () => !signal?.aborted && !drain.isPublicationQuiescing() && targetCurrent()
            && operations.store.get(scope, operationId)?.state === 'running';
        const blocked = (reasons: Awaited<ReturnType<typeof readMachineMaintenanceBlockers>>) =>
            ({ ...failure('machine_restart_blocked'), details: { kind: 'blocked' as const, reasons: [...reasons] } });

        try {
            return await nativeAdmission.run({ operation: { operationId, kind: 'reboot', signal }, keys: [], allNative: true }, async native => {
                try {
                    if (!await remainsCurrent()) return drain.isPublicationQuiescing()
                        ? unavailable(lifecycleRefusal()) : failure(signal?.aborted ? 'cancelled' : 'plan_changed');
                    const blockers = await readMachineMaintenanceBlockers(runtime.inventory, operationId);
                    if (blockers.length) return blocked(blockers);
                    const bootedAt = runtime.readBootedAt();
                    if (bootedAt === null) return unavailable('required_fact_unavailable');

                    const publishTarget = (
                        task?: { id: string; taskKind: 'machine.reboot.v1'; prompt: ReturnType<typeof MachineSudoPasswordPromptV1Schema.parse> },
                        dispatchStarted = possiblyDispatched,
                    ) => {
                        owner.update({ domainRef: { kind: 'machineReboot', serverId: input.serverId,
                            machineId: target.machineId, installationId: target.installationId,
                            ...(task ? { task } : {}),
                            ...(dispatchStarted ? { basis: { bootedAt, dispatchStarted: true } } : {}) } });
                    };
                    publishTarget();
                    const shutdown = new AbortController();
                    const effectSignal = signal ? AbortSignal.any([signal, shutdown.signal]) : shutdown.signal;
                    const stopForShutdown = () => {
                        if (!possiblyDispatched && drain.isPublicationQuiescing()) shutdown.abort();
                    };
                    const unsubscribe = drain.subscribe(stopForShutdown);
                    let outcome: Awaited<ReturnType<typeof runElevatedMachineReboot>>;
                    let finalBlockers: typeof blockers = [];
                    try {
                        stopForShutdown();
                        const elevate = (taskContext?: InteractiveSystemTaskContext) => runElevatedMachineReboot({
                            machineId: target.machineId, operationId, signal: effectSignal,
                            onRebootDispatch: async () => {
                                publishTarget(undefined, true);
                                owner.update({ cancellation: 'unsupported' });
                                try {
                                    await operations.store.retainRebootDispatch(scope, operationId);
                                } catch (error) {
                                    custodyUnavailable = true;
                                    throw error;
                                }
                                possiblyDispatched = true;
                                await operations.publishCurrentSnapshot(scope, operationId).catch(() => {});
                            },
                        }, {
                            ...runtime.captureElevation(target),
                            ...(taskContext ? { prompt: question => taskContext.prompt({
                                ...question,
                                data: { promptId: operationId, administratorUsername: readAdministratorUsername(question.data) },
                                validateResponse: async authorization => {
                                    await assertMachineSystemTaskResponseCurrent(authorization, {
                                        admission, verifyCurrent: async () => !effectSignal.aborted && await remainsCurrent(),
                                    });
                                    await question.validateResponse?.(authorization);
                                },
                            }) } : {}),
                            verifyCurrent: async boundary => {
                                if (effectSignal.aborted || !await remainsCurrent()) return false;
                                if (boundary !== 'reboot_dispatch') return true;
                                finalBlockers = await readMachineMaintenanceBlockers(runtime.inventory, operationId);
                                return !finalBlockers.length && !effectSignal.aborted && await remainsCurrent();
                            },
                        });
                        if (input.attendInApp && admission.encryptionMode === 'e2ee' && context.authority === 'present_user') {
                            const tasks = getLiveSystemTasksRunnerAdapter();
                            let elevated: typeof outcome | undefined;
                            const task = await tasks.startAdmitted({ run: async taskContext => {
                                elevated = await elevate(taskContext);
                                return { operationId };
                            } }, 'machine.reboot.v1', {
                                started: () => {},
                                prompt: ({ taskId }, question) => {
                                    const parsed = MachineSudoPasswordPromptV1Schema.safeParse({
                                        kind: question?.kind, adminUsername: readAdministratorUsername(question?.data),
                                    });
                                    publishTarget(parsed.success ? { id: taskId, taskKind: 'machine.reboot.v1', prompt: parsed.data } : undefined);
                                },
                            });
                            const cancel = () => { void tasks.cancel(task); };
                            effectSignal.addEventListener('abort', cancel, { once: true });
                            if (effectSignal.aborted) cancel();
                            try { await tasks.wait(task); }
                            finally { effectSignal.removeEventListener('abort', cancel); }
                            outcome = elevated ?? { outcome: 'not_applied', reasonCode: effectSignal.aborted ? 'cancelled' : 'denied' };
                        } else {
                            outcome = await elevate();
                        }
                    } finally { unsubscribe(); }

                    if (outcome.outcome === 'not_applied') {
                        if (possiblyDispatched) await operations.store.clearRefusedRebootDispatch(scope, operationId);
                        possiblyDispatched = false;
                        publishTarget();
                        if (drain.isPublicationQuiescing()) return unavailable(lifecycleRefusal());
                        if (finalBlockers.length) return blocked(finalBlockers);
                        if (custodyUnavailable) return unavailable('required_fact_unavailable');
                        if (outcome.reasonCode === 'plan_stale') return failure('plan_changed');
                        return { ...failure(outcome.reasonCode), details: { kind: 'failed', reasonCode: outcome.reasonCode } };
                    }
                    if (outcome.outcome === 'needs_attendance') return unavailable('needs_attendance');
                    possiblyDispatched = true;
                    if (outcome.outcome === 'dispatched') {
                        const result = { kind: 'accepted', operation: { operationId }, bootedAt } satisfies MachineRebootResultV1;
                        await operations.store.acknowledgeRebootDispatch(scope, operationId, result);
                        return result;
                    }
                    return failure('action_outcome_unknown');
                } finally {
                    if (possiblyDispatched) nativeAdmission.markUnsettled(native);
                }
            });
        } catch (error) {
            if (possiblyDispatched) return failure('action_outcome_unknown');
            if (signal?.aborted) return failure('cancelled');
            if (error instanceof MachineNativeEffectAdmissionError) return failure(error.code);
            return unavailable('admission_unavailable');
        } finally {
            release(possiblyDispatched);
        }
    };
}
