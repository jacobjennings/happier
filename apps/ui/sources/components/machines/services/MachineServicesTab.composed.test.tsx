import { computeExternalActionRequestEnvelopeDigestV1 } from '@happier-dev/protocol/actions/externalActionExecutionAuthorization';
import * as React from 'react';
import { afterEach, expect, it, onTestFinished, vi } from 'vitest';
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
import { MachinePageTabBodies } from '../page/MachinePageTabBodies';
import { createSystemdJournalFixture } from './systemdJournal.testkit';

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

it.each(['snapshot', ...(process.env.HAPPIER_TEST_SYSTEMD_JOURNAL === '1' ? ['journal'] : [])])(
    'reads the selected generation and follows the exact %s Resource from the Machine Services tab', async kind => {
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
    const journal = kind === 'journal' ? createSystemdJournalFixture() : null;
    if (journal) onTestFinished(journal.dispose);
    const first = journal ? await journal.read() : page('redacted first line');
    if (first.kind !== 'page') throw new Error('Initial journal read did not return a page');
    const changed = page('redacted changed line');
    const bytes = new TextEncoder().encode(JSON.stringify(changed));
    const digest = computePluginUiArtifactSha256DigestV1(bytes);
    const firstDigest = computePluginUiArtifactSha256DigestV1(new TextEncoder().encode(JSON.stringify(first)));
    let openedPageDigest = firstDigest;
    const methods: string[] = [];
    let loseFirstPoll = true;
    let invalidate = true;
    let generationChanged = false;
    let openCount = 0;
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
            if (generationChanged) {
                return { body: { v: 1, actionId, requestId: envelope.requestId, execution: {
                    ok: false, errorCode: 'service_generation_changed', error: 'service_generation_changed',
                } } };
            }
            if (journal && openCount > 0) {
                result = await journal.read();
                openedPageDigest = computePluginUiArtifactSha256DigestV1(new TextEncoder().encode(JSON.stringify(result)));
            }
        } else {
            const { method, params } = continuation;
            methods.push(method);
            expect(params.resource).toEqual({ hostRead: 'machines.services.logs', input, expectedGeneration: 'native-worker', sourceRevision: first.page.sourceRevision });
            switch (continuation.method) {
                case RPC_METHODS.DAEMON_PLUGIN_UI_RESOURCE_WATCH_OPEN:
                    await journal?.open(continuation.params.subscriptionId, first.page.sourceRevision);
                    openCount += 1;
                    result = { ok: true, subscriptionId: continuation.params.subscriptionId, digest: openedPageDigest };
                    break;
                case RPC_METHODS.DAEMON_PLUGIN_UI_RESOURCE_WATCH_NEXT:
                    if (loseFirstPoll) {
                        loseFirstPoll = false;
                        return { body: { v: 1, actionId, requestId: envelope.requestId, execution: {
                            ok: false, errorCode: 'outcome_uncertain', error: 'outcome_uncertain',
                        } } };
                    }
                    if (invalidate) {
                        invalidate = false;
                        const nextDigest = journal ? await journal.nextDigest(continuation.params.subscriptionId, firstDigest) : digest;
                        result = { ok: true, status: 'event', event: { version: 1, subscriptionId: continuation.params.subscriptionId,
                            kind: 'invalidated', digest: nextDigest } };
                    } else {
                        await pendingNext;
                        result = { ok: true, status: 'idle' };
                    }
                    break;
                case RPC_METHODS.DAEMON_PLUGIN_UI_RESOURCE_READ: {
                    const snapshot = journal ? new TextEncoder().encode(JSON.stringify(await journal.read())) : bytes;
                    result = { ok: true, resource: params.resource, contentType: 'application/json', bytesBase64: encodeBase64(snapshot, 'base64'),
                        digest: computePluginUiArtifactSha256DigestV1(snapshot) };
                    break;
                }
                case RPC_METHODS.DAEMON_PLUGIN_UI_RESOURCE_WATCH_CLOSE:
                    if ('subscriptionId' in continuation.params) await journal?.close(continuation.params.subscriptionId);
                    result = { ok: true, closed: true };
                    break;
            }
        }
        return { body: { v: 1, actionId, requestId: envelope.requestId, execution: { ok: true, result } } };
    } });
    const services = resolveMachinePageTab({ tab: 'services' });
    const otherTab = { ...resolveMachinePageTab({ tab: 'overview' }).entry, Body: () => null };
    const other = { entry: otherTab, params: otherTab.parseParams({}) };
    const pageFor = (active: typeof services) => <MachinePageTabBodies
        tabs={[services.entry, otherTab]} active={active}
        body={{ serverId, machineId, machineName: 'Machine', online: true, setParams: () => {} }}
        barAccessoriesInBar={false} footer={null} footerShown={false} />;
    const screen = await renderScreen(pageFor(services));
    try {
        await waitForHomeGovernance(() => expect(screen.findByTestId('machine-service-logs-open.worker')).toBeTruthy());
        await screen.pressByTestIdAsync('machine-service-logs-open.worker');
        if (journal) {
            expect(first.page.truncated).toBe(true);
            expect(first.page.text).toMatch(/entry 22:[\s\S]+entry 23:/u);
            expect(first.page.nextCursor).not.toBeNull();
            await waitForHomeGovernance(() => expect(openCount).toBe(2));
            expect(methods.filter(method => method === RPC_METHODS.DAEMON_PLUGIN_UI_RESOURCE_READ)).toHaveLength(0);
            journal.append('redacted changed line');
            await waitForHomeGovernance(() => {
                const visible = screen.findByTestId('machine-service-log-content')?.props.children;
                expect(visible).toContain('redacted changed line');
                expect(visible).not.toContain('oldest journal line');
            });
            expect(methods.filter(method => method === RPC_METHODS.DAEMON_PLUGIN_UI_RESOURCE_READ)).toHaveLength(1);
            await expect(journal.read(first.page.nextCursor!)).resolves.toMatchObject({
                kind: 'page', page: { sourceRevision: first.page.sourceRevision, text: 'redacted changed line\n' },
            });
        } else {
            await waitForHomeGovernance(() => expect(screen.findByTestId('machine-service-log-content')?.props.children).toBe('redacted changed line'));
        }
        expect(methods.filter(method => method === RPC_METHODS.DAEMON_PLUGIN_UI_RESOURCE_WATCH_OPEN)).toHaveLength(2);
        await screen.update(pageFor(other));
        await waitForHomeGovernance(() => expect(methods).toContain(RPC_METHODS.DAEMON_PLUGIN_UI_RESOURCE_WATCH_CLOSE));
        await screen.update(pageFor(services));
        await waitForHomeGovernance(() => {
            expect(methods.filter(method => method === RPC_METHODS.DAEMON_PLUGIN_UI_RESOURCE_WATCH_OPEN)).toHaveLength(3);
            if (journal) expect(screen.findByTestId('machine-service-log-content')?.props.children).toContain('redacted changed line');
        });
        await screen.pressByTestIdAsync('machine-service-logs-back');
        await waitForHomeGovernance(() => {
            expect(methods.filter(method => method === RPC_METHODS.DAEMON_PLUGIN_UI_RESOURCE_WATCH_CLOSE)).toHaveLength(2);
            expect(screen.findByTestId('machine-service-log-content')).toBeNull();
        });
        generationChanged = true;
        await waitForHomeGovernance(() => expect(screen.findByTestId('machine-service-logs-open.worker')).toBeTruthy());
        await screen.pressByTestIdAsync('machine-service-logs-open.worker');
        await waitForHomeGovernance(() => {
            expect(screen.getTextContent()).toContain('machineDetailPage.serviceLogs.sourceChanged');
            expect(screen.findByTestId('machine-service-log-content')).toBeNull();
            expect(methods.filter(method => method === RPC_METHODS.DAEMON_PLUGIN_UI_RESOURCE_WATCH_OPEN)).toHaveLength(3);
        });
    } finally {
        releaseNext();
    }
});
