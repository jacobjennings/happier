import { computeExternalActionRequestEnvelopeDigestV1 } from '@happier-dev/protocol/actions/externalActionExecutionAuthorization';
import * as React from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import {
    bindExternalActionExecutionAuthorizationHttpPathV1,
    ExternalActionExecutionAuthorizationRequestV1Schema,
    ExternalActionRequestEnvelopeV1Schema,
} from '@happier-dev/protocol/actions/externalActionApi';
import { computePluginUiArtifactSha256DigestV1 } from '@happier-dev/protocol/plugins/ui';
import { RPC_METHODS } from '@happier-dev/protocol/rpc/methods';
import { encodeBase64 } from '@happier-dev/protocol/crypto/base64';

import { createMachineReadBatchResponseFixture, createPlainMachineRowFixture } from '@/dev/testkit/fixtures/machineFixtures';
import { createHomeGovernanceHarness, installHomeGovernanceBoundaries, waitForHomeGovernance } from '@/dev/testkit/harness/homeGovernanceHarness';
import { renderScreen, standardCleanup } from '@/dev/testkit';

vi.mock('react-native', async () => (await import('@/dev/testkit/mocks/reactNative')).createReactNativeWebMock());
vi.mock('react-native-unistyles', async () => (await import('@/dev/testkit/mocks/unistyles')).createUnistylesMock());
vi.mock('@/text', async () => (await import('@/dev/testkit/mocks/text')).createTextModuleMock());

const homes = createHomeGovernanceHarness();
installHomeGovernanceBoundaries(homes);
const { resolveMachinePageTab } = await import('../page/machinePageTabs');

afterEach(async () => {
    standardCleanup();
    await homes.reset();
});

it('reads the selected generation and follows the exact native Resource from the Machine Services tab', async () => {
    await homes.reset();
    const serverIdentityId = 'srv_service_logs';
    const serverId = await homes.addHome({ name: 'Logs', serverUrl: 'https://service-logs.test',
        serverIdentityId, accountId: 'owner', currentAccount: true, active: false });
    const machineId = 'machine-1';
    const machine = { ...createPlainMachineRowFixture({ id: machineId, accountId: 'owner' }), installationId: 'installation-1' };
    homes.answer(serverId, `/v1/machines/${machineId}`, { body: { machine } });
    homes.answer(serverId, 'POST /v1/machines/read-batch', { select: async body => ({
        body: await createMachineReadBatchResponseFixture(body, id => id === machineId ? machine : null).json(),
    }) });
    homes.answer(serverId, '/v1/actions/machines.services.list', { select: body => {
        const envelope = ExternalActionRequestEnvelopeV1Schema.parse(body);
        return { body: { v: 1, actionId: 'machines.services.list', requestId: envelope.requestId, execution: {
            ok: true, result: { kind: 'snapshot', services: [
                { serviceId: 'worker', name: 'Worker', authority: 'plugin', generation: 'native-worker',
                    lifecyclePurpose: 'development', state: 'running',
                    capabilities: { logs: true, start: false, stop: false, restart: false, accounting: false } },
            ] },
        } } };
    } });
    const actionId = 'machines.services.logs.read' as const;
    const input = { serverId, machineId, serviceId: 'worker' };
    const page = (text: string) => ({ kind: 'page', page: { sourceRevision: 'source-1', text, nextCursor: null, truncated: false } });
    const first = page('redacted first line');
    const changed = page('redacted changed line');
    const bytes = new TextEncoder().encode(JSON.stringify(changed));
    const digest = computePluginUiArtifactSha256DigestV1(bytes);
    const firstDigest = computePluginUiArtifactSha256DigestV1(new TextEncoder().encode(JSON.stringify(first)));
    const methods: string[] = [];
    let invalidate = true;
    let releaseNext!: () => void;
    const pendingNext = new Promise<void>(resolve => { releaseNext = resolve; });
    homes.answer(serverId, bindExternalActionExecutionAuthorizationHttpPathV1(actionId), { select: raw => {
        const { envelope } = ExternalActionExecutionAuthorizationRequestV1Schema.parse(raw);
        return { body: { v: 1, token: 'home-proof', binding: { accountId: 'owner', custodianAccountId: 'owner',
            serverIdentityId, machineId, installationId: 'installation-1', accountEncryptionMode: 'plain',
            authentication: { kind: 'account', tokenEpoch: 0 }, actionId, requestId: envelope.requestId, target: envelope.target,
            requestEnvelopeDigest: computeExternalActionRequestEnvelopeDigestV1(envelope) } } };
    } });
    homes.answer(serverId, `/v1/actions/${actionId}`, { select: async raw => {
        const request = ExternalActionExecutionAuthorizationRequestV1Schema.parse(raw);
        expect(request.executionAuthorization?.binding.requestEnvelopeDigest).toBe(computeExternalActionRequestEnvelopeDigestV1(request.envelope));
        const envelope = ExternalActionRequestEnvelopeV1Schema.parse(request.envelope);
        expect(envelope.input).toEqual(input);
        const continuation = envelope.resourceContinuation;
        let result: unknown = first;
        if (!continuation) {
            expect(envelope.machineServiceLogsGeneration).toEqual({ expectedGeneration: 'native-worker' });
        } else {
            const { method, params } = continuation;
            methods.push(method);
            expect(params.resource).toEqual({ hostRead: 'machines.services.logs', input, expectedGeneration: 'native-worker', sourceRevision: 'source-1' });
            switch (continuation.method) {
                case RPC_METHODS.DAEMON_PLUGIN_UI_RESOURCE_WATCH_OPEN:
                    result = { ok: true, subscriptionId: continuation.params.subscriptionId, digest: firstDigest };
                    break;
                case RPC_METHODS.DAEMON_PLUGIN_UI_RESOURCE_WATCH_NEXT:
                    if (invalidate) {
                        invalidate = false;
                        result = { ok: true, status: 'event', event: { version: 1, subscriptionId: continuation.params.subscriptionId,
                            kind: 'invalidated', digest } };
                    } else {
                        await pendingNext;
                        result = { ok: true, status: 'idle' };
                    }
                    break;
                case RPC_METHODS.DAEMON_PLUGIN_UI_RESOURCE_READ:
                    result = { ok: true, resource: params.resource, contentType: 'application/json', bytesBase64: encodeBase64(bytes, 'base64'), digest };
                    break;
                case RPC_METHODS.DAEMON_PLUGIN_UI_RESOURCE_WATCH_CLOSE:
                    result = { ok: true, closed: true };
                    break;
            }
        }
        return { body: { v: 1, actionId, requestId: envelope.requestId, execution: { ok: true, result } } };
    } });
    const { entry: { Body }, params } = resolveMachinePageTab({ tab: 'services' });
    const screen = await renderScreen(<Body serverId={serverId} machineId={machineId} machineName="Machine" online
        params={params} setParams={() => {}} />);
    try {
        await waitForHomeGovernance(() => expect(screen.findByTestId('machine-service-logs-open.worker')).toBeTruthy());
        await screen.pressByTestIdAsync('machine-service-logs-open.worker');
        await waitForHomeGovernance(() => expect(screen.findByTestId('machine-service-log-content')?.props.children).toBe('redacted changed line'));
        await screen.pressByTestIdAsync('machine-service-logs-back');
        await waitForHomeGovernance(() => expect(methods).toContain(RPC_METHODS.DAEMON_PLUGIN_UI_RESOURCE_WATCH_CLOSE));
        expect(screen.findByTestId('machine-service-log-content')).toBeNull();
    } finally {
        releaseNext();
    }
});
