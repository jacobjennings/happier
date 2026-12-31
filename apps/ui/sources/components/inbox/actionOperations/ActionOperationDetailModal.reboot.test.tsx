import 'fake-indexeddb/auto';
import * as React from 'react';
import { act } from 'react-test-renderer';
import { expect, it, vi } from 'vitest';
import { ACTION_OPERATION_RPC_METHODS_V2, ActionOperationSnapshotV1Schema } from '@happier-dev/protocol/actions/operations/v1';
import { RPC_METHODS } from '@happier-dev/protocol/rpc';

import { renderScreen, standardCleanup } from '@/dev/testkit';
import { createHomeGovernanceHarness, installHomeGovernanceBoundaries, waitForHomeGovernance } from '@/dev/testkit/harness/homeGovernanceHarness';
import { loadSyncSingletonForTests } from '@/dev/testkit/harness/syncSingletonLoader';
import { actionOperationStore } from '@/sync/domains/actionOperations/actionOperationStore';

const rpc = vi.hoisted(() => vi.fn());
// Keep the real form, Action front door, and response adapter above the remote Machine boundary.
vi.mock('@/sync/runtime/orchestration/serverScopedRpc/serverScopedMachineRpc', () => ({ machineRpcWithServerScope: rpc }));
vi.mock('react-native', async () => (await import('@/dev/testkit/mocks/reactNative')).createReactNativeWebMock());
vi.mock('react-native-unistyles', async () => (await import('@/dev/testkit/mocks/unistyles')).createUnistylesMock());
vi.mock('expo-router', async () => (await import('@/dev/testkit/mocks/router')).createExpoRouterMock().module);
vi.mock('@/text', async () => (await import('@/dev/testkit/mocks/text')).createTextModuleMock({ translate: key => key }));

const homes = createHomeGovernanceHarness();
installHomeGovernanceBoundaries(homes);
await loadSyncSingletonForTests();
const { ActionOperationDetailModal } = await import('./ActionOperationDetailModal');

it('submits the secure administrator field only for the reviewed reboot installation', async () => {
    const accountId = 'account-1';
    const machineId = 'machine-1';
    const installationId = 'reviewed-installation';
    const serverId = await homes.addHome({ name: 'Review Home', serverUrl: 'https://review-reboot.test', accountId, currentAccount: true });
    const task = { id: 'question', taskKind: 'machine.reboot.v1', prompt: { kind: 'sudo.password', adminUsername: 'ops' } } as const;
    const target = { kind: 'machineReboot', serverId, machineId, installationId } as const;
    const snapshot = ActionOperationSnapshotV1Schema.parse({
        version: 1, operationId: 'reboot-operation', revision: 3, actionId: 'machines.reboot', state: 'running',
        scope: { accountId, machineId }, title: 'Reboot Machine', createdAt: 1_000, startedAt: 1_100,
        cancellation: 'supported', domainRef: { ...target, task },
    });
    let currentInstallationId = 'replacement-installation';
    rpc.mockImplementation(async ({ method }) => {
        if (method === ACTION_OPERATION_RPC_METHODS_V2.get) {
            return { kind: 'found', operation: { ...snapshot, domainRef: { ...target, task, installationId: currentInstallationId } } };
        }
        if (method === RPC_METHODS.CAPABILITIES_INVOKE) return { ok: true, result: { ok: true } };
        throw new Error(`Unexpected Machine request: ${method}`);
    });

    actionOperationStore.mergeSnapshots({ serverId, snapshots: [snapshot] });
    const screen = await renderScreen(<ActionOperationDetailModal serverId={serverId} operationId={snapshot.operationId} onClose={vi.fn()} />);
    const responses = () => rpc.mock.calls.filter(([request]) => request.method === RPC_METHODS.CAPABILITIES_INVOKE);
    const enterAnswer = () => act(async () => screen.changeTextByTestId('reboot-administrator-password', 'fixture-password'));
    try {
        expect(screen.findByTestId('reboot-administrator-password')?.props.secureTextEntry).toBe(true);
        expect(screen.findByTestId('action-operation-cancel')).toBeTruthy();
        await enterAnswer();
        await screen.pressByTestIdAsync('reboot-administrator-submit');
        await waitForHomeGovernance(() => expect(screen.getTextContent()).toContain('inbox.actionOperations.rebootAttendance.failed'));
        expect(responses()).toHaveLength(0);

        currentInstallationId = installationId;
        await enterAnswer();
        await screen.pressByTestIdAsync('reboot-administrator-submit');
        await waitForHomeGovernance(() => expect(responses()).toEqual([[expect.objectContaining({
            serverId, accountId, machineId, expectedInstallationId: installationId, requireEncryptedPayload: true,
            payload: { id: 'tool.systemTasks', method: 'respond', params: {
                taskId: task.id, expectedPromptKind: task.prompt.kind, expectedPromptId: snapshot.operationId,
                answer: { password: 'fixture-password' },
            } },
        })]]));
        expect(homes.artifacts(serverId).list()).toHaveLength(0);

        await act(async () => {
            actionOperationStore.mergeSnapshots({ serverId, snapshots: [{ ...snapshot, revision: 4, domainRef: target }] });
        });
        expect(screen.findByTestId('reboot-administrator-password')).toBeNull();
    } finally {
        await screen.unmount();
        actionOperationStore.reset();
        await homes.reset();
        standardCleanup();
    }
});
