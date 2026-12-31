import type { ActionExecutorDeps } from '@happier-dev/protocol';
import { sameStrictJsonValue } from '@happier-dev/protocol/json/strictJsonValue';
import { readRpcErrorCode } from '@happier-dev/protocol/rpcErrors';
import { z } from 'zod/mini';

import { managedMachineOperationMatchesResource } from '@/components/settings/machines/managed/managedMachineResource';
import { createManagedMachineActionClient, ManagedMachineActionError } from '@/sync/api/machines/managedMachineActions';
import { isActionAccountScopeChangedError } from '@/sync/domains/scope/actionAccountScopeError';
import { areServerProfileIdentifiersEquivalent } from '@/sync/domains/server/serverProfiles';
import { getActionOperation } from '@/sync/ops/actionOperations';
import { machineCapabilitiesInvoke } from '@/sync/ops/capabilities';
import { captureLazyActionAccountContext, withActionAccountRequestSignal, type LazyActionAccountContext } from './actionAccountContext';

const PendingPromptSchema = z.object({ pendingPrompt: z.object({
    kind: z.string(),
    data: z.record(z.string(), z.unknown()),
}) });

/** Answer only the bound installer's current question, using the captured App Account. */
export function createManagedMachineInstallationRespond(captured?: LazyActionAccountContext): NonNullable<ActionExecutorDeps['machineManagedInstallationRespond']> {
    return async (input, context) => {
        const fail = (errorCode: string) => ({ ok: false as const, errorCode, error: errorCode });
        if ((context.serverId && !areServerProfileIdentifiersEquivalent(context.serverId, input.serverId))
            || (captured && !areServerProfileIdentifiersEquivalent(captured.serverId, input.serverId))) return fail('server_target_mismatch');
        let account = captured;
        try {
            const currentAccount = account ??= await captureLazyActionAccountContext(input.serverId, context.signal);
            return await withActionAccountRequestSignal(currentAccount, context.signal, async signal => {
                currentAccount.assertCurrent();
                if (currentAccount.serverIdentityId !== input.homeId) return fail('server_target_mismatch');
                if (currentAccount.credentialAuthorityKind !== 'account'
                    || (context.expectedAccountId && context.expectedAccountId !== currentAccount.accountId)
                    || (context.runtimeAccountId && context.runtimeAccountId !== currentAccount.accountId)) return fail('action_account_scope_changed');
                const machine = await createManagedMachineActionClient({ request: currentAccount.request }).execute('machines.managed.get',
                    { homeId: input.homeId, managedId: input.managedId }, { signal });
                if (machine.id !== input.managedId || machine.homeId !== input.homeId || machine.custodianAccountId !== currentAccount.accountId
                    || machine.creationState !== 'active' || machine.allocation !== 'bound' || !machine.resource
                    || machine.archivedAt !== undefined || machine.cleanup || machine.desired === 'delete') return fail('no_prompt');
                const machineId = machine.controller.machineId;
                const scope = { machineId, serverId: currentAccount.serverId, accountId: currentAccount.accountId, signal };
                const found = await getActionOperation({ ...scope, operationId: input.operationId, requireCurrentDomainFacts: true });
                if (found.kind !== 'found') return fail('no_prompt');
                const operation = found.operation;
                if (operation.operationId !== input.operationId || operation.state !== 'running'
                    || operation.scope.accountId !== currentAccount.accountId || operation.domainRef?.kind !== 'managedMachine'
                    || !managedMachineOperationMatchesResource(machine, operation)) return fail('no_prompt');
                const task = operation.domainRef.bootstrapTask;
                const expectedPromptKind = input.purpose === 'establish' ? 'administrator.establish' : input.prompt.kind;
                if (task?.id !== input.taskId || task.prompt?.kind !== expectedPromptKind
                    || (input.purpose === 'approve' && task.prompt.message !== input.prompt.message)) return fail('no_prompt');

                const sshTrust = input.purpose === 'approve' && (input.prompt.kind === 'ssh.trustHost' || input.prompt.kind === 'ssh.replaceHostKey')
                    ? input.prompt : null;
                let expectedPromptId: string | undefined;
                if (sshTrust) {
                    // The snapshot is for review. Read the live question and bind delivery to its task-owned identity.
                    const polled = await machineCapabilitiesInvoke(machineId, { id: 'tool.systemTasks', method: 'poll',
                        params: { taskId: task.id, cursor: Number.MAX_SAFE_INTEGER } }, scope);
                    const pending = PendingPromptSchema.safeParse(polled.supported && polled.response.ok ? polled.response.result : null);
                    if (!pending.success || pending.data.pendingPrompt.kind !== sshTrust.kind) return fail('no_prompt');
                    const { host, fingerprint, keyType, existingFingerprint, promptId } = pending.data.pendingPrompt.data;
                    if (!sameStrictJsonValue(sshTrust, { kind: task.prompt.kind, message: task.prompt.message,
                        host, fingerprint, keyType: keyType ?? null, existingFingerprint: existingFingerprint ?? null })) return fail('no_prompt');
                    // New snapshots with SSH evidence always come from a task that binds the answer by ID.
                    if (typeof promptId === 'string') expectedPromptId = promptId;
                    else if ('fingerprint' in task.prompt) return fail('no_prompt');
                }

                currentAccount.assertCurrent();
                signal?.throwIfAborted();
                const answer = input.purpose === 'establish' ? { password: input.password }
                    : sshTrust ? { trusted: input.approved }
                    : expectedPromptKind === 'daemon.replaceRemoteBackgroundServices' ? { replaceExistingServices: input.approved }
                    : { approved: input.approved };
                const delivered = await machineCapabilitiesInvoke(machineId, { id: 'tool.systemTasks', method: 'respond',
                    params: { taskId: task.id, expectedPromptKind, answer,
                        ...(input.purpose === 'establish' ? { expectedPromptId: input.promptId }
                            : expectedPromptId !== undefined ? { expectedPromptId } : {}) },
                }, scope);
                if (!delivered.supported) return fail(delivered.requestDisposition === 'outcomeUnknown'
                    ? 'outcome_uncertain' : delivered.reason === 'not-supported' ? 'unsupported_action' : 'managed_request_failed');
                return delivered.response.ok ? { taskId: task.id } : fail(delivered.response.error.code ?? 'managed_request_failed');
            });
        } catch (error) {
            if (error instanceof ManagedMachineActionError) return fail(error.code);
            if (isActionAccountScopeChangedError(error)) return fail('action_account_scope_changed');
            const code = readRpcErrorCode(error);
            if (code && !context.signal?.aborted) return fail(code);
            throw error;
        } finally { if (!captured) account?.dispose(); }
    };
}
