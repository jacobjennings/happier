import type { ActionExecutorDeps } from '@happier-dev/protocol';
import type { MachineRebootResultV1 } from '@happier-dev/protocol/actions/specs/machine/reboot';
import { MachineSudoPasswordPromptV1Schema } from '@happier-dev/protocol/machines/adminAccessV1';
import { doesMachineRpcTargetMatchAdmission } from '@/api/machine/machineRpcAuthorization';
import { assertMachineSystemTaskResponseCurrent } from '@/capabilities/service';
import { getLiveSystemTasksRunnerAdapter } from '@/capabilities/systemTasks/liveSystemTasksRunner';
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

const failure = (errorCode: string) => ({ ok: false as const, errorCode, error: errorCode });
const unavailable = (reason: Extract<MachineRebootResultV1, { kind: 'unavailable' }>['reason']) =>
    ({ ok: false as const, errorCode: reason, error: reason, details: { kind: 'unavailable' as const, reason } });

/** Runs only as the effect of the reviewed Action on its receiving installation. */
export function createMachineRebootAction(runtime: MachineRebootRuntime): NonNullable<ActionExecutorDeps['machineReboot']> {
    return async ({ input, context }) => {
        const ingress: RpcActionExecutorContext = context;
        const admission = ingress.machineAdmission;
        const target = runtime.target();
        if (!admission || admission.role !== 'manage' || admission.actorAccountId !== admission.custodianAccountId) {
            return failure('machine_admission_required');
        }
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

                    const publishTask = (taskId: string, prompt?: ReturnType<typeof MachineSudoPasswordPromptV1Schema.parse>) => {
                        owner.update({ domainRef: { kind: 'machineReboot', serverId: input.serverId,
                            machineId: target.machineId, installationId: target.installationId,
                            task: { id: taskId, taskKind: 'machine.reboot.v1', ...(prompt ? { prompt } : {}) },
                            ...(possiblyDispatched ? { basis: { bootedAt, dispatchStarted: true } } : {}) } });
                    };

                    const tasks = getLiveSystemTasksRunnerAdapter();
                    let outcome: Awaited<ReturnType<typeof runElevatedMachineReboot>> | undefined;
                    let finalBlockers: typeof blockers = [];
                    let taskId: string | undefined;
                    const task = await tasks.startAdmitted({ run: async taskContext => {
                        const taskSignal = signal && taskContext.signal ? AbortSignal.any([signal, taskContext.signal])
                            : signal ?? taskContext.signal;
                        const verifyCurrent = async () => !taskSignal?.aborted && await remainsCurrent();
                        outcome = await runElevatedMachineReboot({
                            machineId: target.machineId, operationId, signal: taskSignal,
                            onRebootDispatch: async () => {
                                if (!taskId) throw new Error('admission_unavailable');
                                possiblyDispatched = true;
                                publishTask(taskId);
                                owner.update({ cancellation: 'unsupported', progress: { phase: 'reboot.dispatching' } });
                                await operations.publishCurrentSnapshot(scope, operationId).catch(() => {});
                            },
                        }, {
                            ...runtime.captureElevation(target),
                            emit: taskContext.emit,
                            prompt: question => taskContext.prompt({ ...question, validateResponse: async authorization => {
                                await assertMachineSystemTaskResponseCurrent(authorization, { admission, verifyCurrent });
                                await question.validateResponse?.(authorization);
                            } }),
                            verifyCurrent: async boundary => {
                                if (!await verifyCurrent()) return false;
                                if (boundary !== 'reboot_dispatch') return true;
                                finalBlockers = await readMachineMaintenanceBlockers(runtime.inventory, operationId);
                                return !finalBlockers.length && await verifyCurrent();
                            },
                        });
                        return { operationId };
                    } }, 'machine.reboot.v1', {
                        started: task => { taskId = task.taskId; publishTask(task.taskId); },
                        prompt: (task, question) => {
                            const data = question?.data;
                            const prompt = question?.kind === 'sudo.password' && data && typeof data === 'object'
                                && 'administratorUsername' in data
                                ? MachineSudoPasswordPromptV1Schema.safeParse({ kind: question.kind, adminUsername: data.administratorUsername }) : null;
                            publishTask(task.taskId, prompt?.success ? prompt.data : undefined);
                        },
                    });
                    const cancel = () => { if (!possiblyDispatched) void tasks.cancel(task); };
                    const unsubscribe = drain.subscribe(() => { if (drain.isPublicationQuiescing()) cancel(); });
                    signal?.addEventListener('abort', cancel, { once: true });
                    if (signal?.aborted || drain.isPublicationQuiescing()) cancel();
                    try { await tasks.wait(task); }
                    finally { unsubscribe(); signal?.removeEventListener('abort', cancel); }

                    if (outcome?.outcome === 'not_applied') {
                        possiblyDispatched = false;
                        publishTask(task.taskId);
                        if (drain.isPublicationQuiescing()) return unavailable(lifecycleRefusal());
                        if (finalBlockers.length) return blocked(finalBlockers);
                        if (outcome.reasonCode === 'plan_stale') return failure('plan_changed');
                        return { ...failure(outcome.reasonCode), details: { kind: 'failed', reasonCode: outcome.reasonCode } };
                    }
                    if (outcome?.outcome === 'needs_attendance') return unavailable('needs_attendance');
                    if (outcome?.outcome === 'outcome_unknown' || outcome?.outcome === 'dispatched') possiblyDispatched = true;
                    if (outcome?.outcome === 'dispatched') {
                        owner.update({ progress: { phase: 'reboot.dispatched' } });
                        return { kind: 'accepted', operation: { operationId }, bootedAt } satisfies MachineRebootResultV1;
                    }
                    if (possiblyDispatched) return failure('action_outcome_unknown');
                    return signal?.aborted ? failure('cancelled') : unavailable('admission_unavailable');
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
