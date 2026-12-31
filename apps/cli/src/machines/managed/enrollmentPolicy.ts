import { isForeignEncryptedManagedAcquisitionV1 } from '@happier-dev/protocol/sessions/creation/sessionRequesterBootstrapV1';
import {
    MachineAdminAccessFieldV1, MachineAdminAccessMutationResultV1Schema,
    MachineAgentIsolationPreviewResultV1Schema, MachineAgentIsolationSetResultV1Schema,
} from '@happier-dev/protocol';
import { resolveManagedMachineEnrollmentAdminAccessV1, resolveManagedMachineEnrollmentAgentIsolationV1,
    type ManagedMachineV1 } from '@happier-dev/protocol/machines/managed/managedMachineV1';
import { dispatchManagedCreationPolicy, type ManagedCreationPolicyChild } from '@/api/externalActionExecutionAuthorization';
import { observeManagedChildApprovalExecution } from '@/api/managedChildApproval';
import { readRequesterAccountActionContext } from '@/daemon/sessionEncryption/requesterAccountActionContext';
import type { ManagedMachineAcquisitionDriverInput, ManagedMachineExecutionOptions } from './acquire';
import { ManagedMachineControllerError } from './controllerErrors';

/** Each effect enters Home as a child of the original admitted creation. */
export async function applyManagedEnrollmentPolicy(machine: ManagedMachineV1, input: ManagedMachineAcquisitionDriverInput,
    options: ManagedMachineExecutionOptions, isCurrent: () => Promise<boolean>): Promise<void> {
    const adminAccess = resolveManagedMachineEnrollmentAdminAccessV1(machine.enrollmentIdentity);
    const isolation = resolveManagedMachineEnrollmentAgentIsolationV1(machine.enrollmentIdentity);
    if (!adminAccess || !isolation || !machine.enrolledMachineId) return;

    const { context, requestId, signal } = options;
    const authorization = context?.externalActionExecutionAuthorization;
    const privateKey = input.externalActionMachineRequestPrivateKey;
    const root = authorization?.binding;
    if (!authorization || !privateKey || root?.actionId !== 'machines.managed.acquire'
        || root.requestId !== requestId || root.machineId !== machine.controller.machineId
        || root.installationId !== machine.controller.installationId || root.serverIdentityId !== machine.homeId) {
        throw new ManagedMachineControllerError('admission_unavailable');
    }
    const target = { serverId: machine.homeId, machineId: machine.enrolledMachineId };
    const requester = readRequesterAccountActionContext(authorization);
    const needsRequesterEncryption = root.accountEncryptionMode === 'e2ee' && !isForeignEncryptedManagedAcquisitionV1(root);
    const encryption = needsRequesterEncryption
        ? await (requester?.resolveEncryption ?? input.resolveEnrollmentPolicyEncryption)?.(signal, authorization) : undefined;
    if (needsRequesterEncryption && encryption?.serverIdentityId !== machine.homeId)
        throw new ManagedMachineControllerError('admission_unavailable');

    const observeApproval = input.observeEnrollmentPolicyApproval;
    const dispatch = async (child: ManagedCreationPolicyChild, label: string): Promise<unknown> => {
        context?.operationProgress?.update({ phase: child.actionId, label });
        const execution = await dispatchManagedCreationPolicy({ ...child, authorization, privateKey,
            installationId: machine.controller.installationId, homeTarget: input.homeTarget, serverHttpBaseUrl: input.serverUrl,
            continuation: { managedId: machine.id, creationRequestId: requestId, expectedIntentRevision: machine.intentRevision },
            authority: context?.authority, material: encryption?.material, signal });
        const settled = await observeManagedChildApprovalExecution({ execution, context, signal, isCurrent,
            expectedOrigin: { actionId: child.actionId, requestId, accountId: root.accountId,
                serverIdentityId: machine.homeId, machineId: target.machineId },
            observeRecordedApprovalExecution: observeApproval && context
                ? ({ artifactId }) => observeApproval({ actionId: child.actionId, artifactId, context, machine, isCurrent })
                : undefined });
        if (!settled.ok) throw new ManagedMachineControllerError(settled.errorCode);
        return settled.result;
    };

    const admin = MachineAdminAccessMutationResultV1Schema.safeParse(await dispatch({ actionId: 'machines.setup.adminAccess.set',
        input: { ...target, adminAccess, expectedAdminAccess: { version: 1, mode: 'none' },
            expectedMetadataVersion: 0, comparison: 'field' } }, 'Configuring administrator access'));
    if (!admin.success || admin.data.status === 'outcomeUnknown') throw new ManagedMachineControllerError('action_outcome_unknown');
    if (!('policy' in admin.data) || !['applied', 'satisfied', 'unchanged'].includes(admin.data.status)
        || !MachineAdminAccessFieldV1.equal(admin.data.policy, adminAccess)) {
        throw new ManagedMachineControllerError('administrator_policy_unconfirmed');
    }

    const desired = { ...target, ...isolation };
    const preview = MachineAgentIsolationPreviewResultV1Schema.safeParse(await dispatch({
        actionId: 'machines.agentIsolation.preview', input: desired,
    }, 'Checking Agent isolation'));
    if (!preview.success) throw new ManagedMachineControllerError('action_outcome_unknown');
    // The guest already published the optional prerequisite failure on its Machine.
    if (preview.data.kind === 'unavailable') return;
    const applied = MachineAgentIsolationSetResultV1Schema.safeParse(await dispatch({ actionId: 'machines.agentIsolation.set', input: {
        ...desired, expectedPolicy: preview.data.policy, expectedMetadataVersion: preview.data.metadataVersion,
        expectedPlanDigest: preview.data.plan.planDigest,
    } }, 'Configuring Agent isolation'));
    if (!applied.success) throw new ManagedMachineControllerError('action_outcome_unknown');
    if (applied.data.kind === 'failed') throw new ManagedMachineControllerError(applied.data.code);
    if (applied.data.kind === 'conflict' || applied.data.kind === 'plan_changed') throw new ManagedMachineControllerError(applied.data.kind);
}
