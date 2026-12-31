import { registerActionSpecRpcHandlers, type RegisterActionSpecRpcHandlersParams } from './registerActionSpecRpcHandlers';

type RebootRpcParams = RegisterActionSpecRpcHandlersParams<'machines.reboot'>;

export function registerDaemonMachineRebootRpcHandler(
    rpcHandlerManager: RebootRpcParams['rpcHandlerManager'],
    params: Pick<RebootRpcParams, 'resolveActionExecutor' | 'observeExecution'> & Readonly<{ machineId: string }>,
): void {
    registerActionSpecRpcHandlers<'machines.reboot'>({
        rpcHandlerManager,
        actionIds: ['machines.reboot'],
        targetMachineId: params.machineId,
        defaultMachineTarget: true,
        observeExecution: params.observeExecution,
        resolveActionExecutor: async request => {
            const admission = request.ingress?.machineAdmission;
            if (!admission || admission.role !== 'manage' || admission.actorAccountId !== admission.custodianAccountId) {
                return { execute: async () => ({ ok: false, errorCode: 'machine_admission_required', error: 'machine_admission_required' }) };
            }
            return await params.resolveActionExecutor?.(request)
                ?? { execute: async () => ({ ok: false, errorCode: 'admission_unavailable', error: 'admission_unavailable' }) };
        },
    });
}
