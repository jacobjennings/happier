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
        resolveActionExecutor: async request => await params.resolveActionExecutor?.(request)
            ?? { execute: async () => ({ ok: false, errorCode: 'admission_unavailable', error: 'admission_unavailable' }) },
    });
}
