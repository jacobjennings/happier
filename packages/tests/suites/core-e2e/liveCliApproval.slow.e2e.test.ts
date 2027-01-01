import { spawn } from 'node:child_process';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { z } from 'zod';

import { upsertEncryptedAccountSettingsV2 } from '../../src/testkit/accountSettings';
import { decodeEncryptedArtifactJsonBase64ForCliAccessKey, fetchArtifactViaApi } from '../../src/testkit/artifactApi';
import { createTestAuth } from '../../src/testkit/auth';
import { accountScopedCryptoMaterialFromCliAccessKey, readCliAccessKey } from '../../src/testkit/cliAccessKey';
import { seedCliAuthForTestAccount } from '../../src/testkit/cliAuth';
import { startHttpRequestRecordingProxy } from '../../src/testkit/httpRequestRecordingProxy';
import { resolveCliTestLaunchSpec } from '../../src/testkit/process/cliLaunchSpec';
import { startServerLight } from '../../src/testkit/process/serverLight';
import { createRunDirs } from '../../src/testkit/runDir';
import { waitFor } from '../../src/testkit/timing';

const run = createRunDirs({ runLabel: 'live-cli-approval' });

it('recovers a disconnected origin, retires a failed pre-claim continuation, and cancels an abrupt exit', async () => {
    const testDir = run.testDir('account-action');
    console.info('[live-cli-approval] Starting SQLite Home');
    const server = await startServerLight({ testDir, dbProvider: 'sqlite' });
    let liveArtifactPath: string | undefined;
    let failOriginReads = false;
    let beforeClaimRead: (() => void | Promise<void>) | undefined;
    let readsUntilBeforeClaim = 0;
    let heldOriginRead: Promise<void> | undefined;
    let originReadReached = false;
    let releaseOriginRead = () => {};
    let claimReached = false;
    let releaseClaim = () => {};
    const heldClaim = new Promise<void>(resolve => { releaseClaim = resolve; });
    const originProxy = await startHttpRequestRecordingProxy({
        targetBaseUrl: server.baseUrl,
        rewriteResponseBody: {
            when: request => failOriginReads && request.method === 'GET' && request.path === liveArtifactPath,
            rewrite: () => { throw new Error('Injected approval Artifact read outage'); },
        },
        delayRequestMs: async request => {
            if (request.method === 'GET' && request.path === liveArtifactPath && beforeClaimRead && --readsUntilBeforeClaim === 0) {
                const intercept = beforeClaimRead;
                beforeClaimRead = undefined;
                await intercept();
            }
            if (request.method === 'GET' && request.path === liveArtifactPath && heldOriginRead) {
                originReadReached = true;
                await heldOriginRead;
            }
            if (request.method === 'POST' && request.path === liveArtifactPath) {
                claimReached = true;
                await heldClaim;
            }
            return 0;
        },
    });
    const children = new Set<ReturnType<typeof spawn>>();
    try {
        const auth = await createTestAuth(server.baseUrl);
        const cliHome = join(testDir, 'cli-home');
        const decidingCliHome = join(testDir, 'deciding-cli-home');
        await seedCliAuthForTestAccount({ cliHome, serverUrl: originProxy.baseUrl, auth, mode: 'dataKey' });
        await seedCliAuthForTestAccount({ cliHome: decidingCliHome, serverUrl: server.baseUrl, auth, mode: 'dataKey' });
        const cliAccessKey = await readCliAccessKey(cliHome);
        if (!cliAccessKey) throw new Error('Missing fixture CLI credentials');
        await upsertEncryptedAccountSettingsV2({
            baseUrl: server.baseUrl, token: auth.token, material: accountScopedCryptoMaterialFromCliAccessKey(cliAccessKey),
            settings: { actionsSettingsV1: { v: 1, actions: {
                'secrets.create': { approvalRequiredSurfaces: ['cli'] },
            } } },
        });
        const env = { ...process.env, CI: '1', HAPPIER_HOME_DIR: cliHome,
            HAPPIER_SERVER_URL: server.baseUrl, HAPPIER_CLI_PRESENT_USER: 'allowed',
            HAPPIER_SOCKET_TRANSPORTS: 'websocket' };
        console.info('[live-cli-approval] Resolving source CLI launch');
        const launch = await resolveCliTestLaunchSpec({ testDir, env }, {
            snapshotDir: join(testDir, 'cli-source'), preferSourceEntrypoint: true,
        });
        function invoke(args: string[], homeDir: string, stdin?: string, terminalPolicy: 'allowed' | 'disallowed' = 'allowed') {
            const child = spawn(launch.command, [...launch.args, ...args, '--json'], {
                cwd: launch.cwd,
                env: { ...env, ...launch.env, HAPPIER_HOME_DIR: homeDir, HAPPIER_CLI_PRESENT_USER: terminalPolicy,
                    HAPPIER_SERVER_URL: homeDir === cliHome ? originProxy.baseUrl : server.baseUrl },
                stdio: 'pipe',
            });
            children.add(child);
            let stdout = '';
            let stderr = '';
            child.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk; });
            child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
            child.stdin.end(stdin);
            const done = new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve, reject) => {
                child.once('error', reject);
                child.once('close', code => {
                    children.delete(child);
                    resolve({ code, stdout, stderr });
                });
            });
            return { child, done };
        }
        async function read(action: string, input: unknown, terminalPolicy?: 'disallowed') {
            const result = await invoke(['actions', 'invoke', action, '--input-json', JSON.stringify(input)],
                decidingCliHome, undefined, terminalPolicy).done;
            return z.object({ ok: z.boolean(), data: z.unknown().optional(), error: z.unknown().optional() })
                .parse(JSON.parse(result.stdout));
        }
        const privateValue = 'private-value-for-the-live-origin';
        const retiredValue = 'private-value-for-the-retired-origin';
        console.info('[live-cli-approval] Starting both original invocations');
        const live = invoke(['secrets', 'create', 'Live secret', '--kind', 'token'], cliHome, privateValue);
        const retired = invoke(['secrets', 'create', 'Retired secret', '--kind', 'token'], cliHome, retiredValue);
        const rows: string[] = [];
        await waitFor(async () => {
            const listed = await read('approval.request.list', { actionId: 'secrets.create', status: 'open' });
            const { items } = z.object({ items: z.array(z.object({ artifactId: z.string() })) }).parse(listed.data);
            rows.splice(0, rows.length, ...items.map(item => item.artifactId));
            return rows.length === 2;
        }, { timeoutMs: 60_000, context: 'both standalone CLI approvals' });
        const ids = new Map<string, string>();
        for (const artifactId of rows) {
            const artifact = await fetchArtifactViaApi({ baseUrl: server.baseUrl, token: auth.token, artifactId });
            const opened = decodeEncryptedArtifactJsonBase64ForCliAccessKey<{ body: string }>({
                encryptedJsonBase64: artifact.body, dataEncryptionKeyBase64: artifact.dataEncryptionKey, cliAccessKey,
            });
            if (typeof opened?.body !== 'string') throw new Error('Could not open the stored approval');
            expect(opened.body).not.toContain(privateValue);
            expect(opened.body).not.toContain(retiredValue);
            const request = z.object({
                approval: z.object({ flow: z.literal('blocking') }),
                actionArgs: z.object({ name: z.string() }),
            }).parse(JSON.parse(opened.body));
            ids.set(request.actionArgs.name, artifactId);
        }
        expect([...ids.keys()].sort()).toEqual(['Live secret', 'Retired secret']);

        const liveArtifactId = ids.get('Live secret');
        if (!liveArtifactId) throw new Error('Missing live approval');
        liveArtifactPath = `/v1/artifacts/${encodeURIComponent(liveArtifactId)}`;
        // The initial read and the connect invalidation bracket the route
        // registration, which the CLI emits before handling the connect wake.
        await waitFor(() => originProxy.count(request => request.method === 'GET'
            && request.path === liveArtifactPath && request.statusCode === 200) >= 2,
        { timeoutMs: 60_000, context: 'origin has connected and reopened the approval Artifact' });
        console.info('[live-cli-approval] Checking authority and interrupted delivery');
        const liveDecision = { artifactId: liveArtifactId, decision: 'approve' };
        const disconnectOrigin = async () => {
            const rejectedUpgrades = () => originProxy.count(request => request.upgraded && request.statusCode === 503);
            const beforeDisconnect = rejectedUpgrades();
            originProxy.setWebSocketAvailable(false);
            await waitFor(() => rejectedUpgrades() > beforeDisconnect,
                { timeoutMs: 60_000, context: 'origin lost its WebSocket and attempted to reconnect' });
        };
        expect(await read('approval.request.decide', liveDecision, 'disallowed'))
            .toMatchObject({ ok: false, error: { code: 'present_user_required' } });
        expect((await read('approval.request.get', { artifactId: liveArtifactId })).data)
            .toMatchObject({ request: { status: 'open' } });
        failOriginReads = true;
        expect(await read('approval.request.decide', liveDecision))
            .toMatchObject({ ok: false, error: { code: 'approval_context_unavailable' } });
        expect(originProxy.entries()).toContainEqual(expect.objectContaining({
            method: 'GET', path: liveArtifactPath, statusCode: 502, error: 'Injected approval Artifact read outage',
        }));
        expect((await read('approval.request.get', { artifactId: liveArtifactId })).data)
            .toMatchObject({ request: { status: 'approved' } });
        failOriginReads = false;

        heldOriginRead = new Promise<void>(resolve => { releaseOriginRead = resolve; });
        const interruptedDecision = read('approval.request.decide', liveDecision);
        // Observe rejection immediately if a later assertion fails before the caller settles.
        void interruptedDecision.catch(() => {});
        await waitFor(() => originReadReached, { timeoutMs: 60_000, context: 'origin opened the approved Artifact for delivery' });
        await disconnectOrigin();
        releaseOriginRead();
        heldOriginRead = undefined;
        expect(await read('approval.request.decide', liveDecision))
            .toMatchObject({ ok: false, error: { code: 'approval_context_unavailable' } });
        expect(claimReached).toBe(false);
        expect(live.child.exitCode).toBeNull();
        expect(live.child.signalCode).toBeNull();
        expect((await read('approval.request.get', { artifactId: liveArtifactId })).data)
            .toMatchObject({ request: { status: 'approved' } });

        const retiredArtifactId = ids.get('Retired secret');
        if (!retiredArtifactId) throw new Error('Missing retirement approval');
        const retiredDecision = { artifactId: retiredArtifactId, decision: 'approve' };
        expect(await read('approval.request.decide', retiredDecision))
            .toMatchObject({ ok: false, error: { code: 'approval_context_unavailable' } });
        expect(retired.child.kill('SIGTERM')).toBe(true);
        await retired.done;
        expect(await read('approval.request.decide', retiredDecision)).toMatchObject({ ok: false, error: {
            code: 'approval_stale', details: { reason: 'live_invocation_unavailable' },
        } });
        expect((await read('approval.request.get', { artifactId: retiredArtifactId })).data)
            .toMatchObject({ request: { status: 'failed', execution: { effectAttempted: false } } });

        const completedOriginReads = () => originProxy.count(request => request.method === 'GET'
            && request.path === liveArtifactPath && request.endedAtMs !== null && request.statusCode === 200);
        // Drain the disconnected handler's read before counting a fresh connect invalidation.
        await waitFor(() => originProxy.entries().every(request => request.method !== 'GET'
            || request.path !== liveArtifactPath || request.endedAtMs !== null),
        { timeoutMs: 60_000, context: 'the old origin read has completed' });
        const readsBeforeReconnect = completedOriginReads();
        originProxy.setWebSocketAvailable(true);
        await waitFor(() => completedOriginReads() > readsBeforeReconnect,
            { timeoutMs: 60_000, context: 'origin reconnected and reopened the approval Artifact' });

        console.info('[live-cli-approval] Checking overlapping approval before execution claim');
        const firstDecision = read('approval.request.decide', liveDecision);
        try {
            await expect(firstDecision).resolves.toMatchObject({ ok: true, data: { status: 'approved' } });
            await waitFor(() => claimReached, { timeoutMs: 60_000, context: 'the original CLI reached the execution claim' });
            expect(await read('approval.request.decide', liveDecision))
                .toMatchObject({ ok: true, data: { status: 'approved' } });
            await disconnectOrigin();
            expect(await read('approval.request.decide', liveDecision))
                .toMatchObject({ ok: false, error: { code: 'approval_context_unavailable' } });
            const unclaimed = await read('approval.request.get', { artifactId: liveArtifactId });
            expect(unclaimed.data).toMatchObject({ request: { status: 'approved' } });
            expect(unclaimed.data).not.toHaveProperty('request.execution');
            expect(live.child.exitCode).toBeNull();
            expect(live.child.signalCode).toBeNull();
        } finally {
            releaseClaim();
        }
        const completed = await live.done;
        expect(JSON.parse(completed.stdout)).toMatchObject({ ok: true });
        expect(completed.code).toBe(0);
        expect(await read('approval.request.decide', liveDecision))
            .toMatchObject({ ok: true, data: { status: 'executed', execution: { ok: true } } });
        await expect(interruptedDecision).resolves.toMatchObject({ ok: false });

        originProxy.setWebSocketAvailable(true);
        async function startApprovedOrigin(name: string) {
            const origin = invoke(['secrets', 'create', name, '--kind', 'token'], cliHome, privateValue);
            let artifactId = '';
            await waitFor(async () => {
                const listed = await read('approval.request.list', { actionId: 'secrets.create', status: 'open' });
                const { items } = z.object({ items: z.array(z.object({ artifactId: z.string() })) }).parse(listed.data);
                const [item] = items;
                if (items.length !== 1 || !item) return false;
                artifactId = item.artifactId;
                liveArtifactPath = `/v1/artifacts/${encodeURIComponent(artifactId)}`;
                return completedOriginReads() >= 2;
            }, { timeoutMs: 60_000, context: `${name} origin has connected` });
            const decision = { artifactId, decision: 'approve' };
            failOriginReads = true;
            expect(await read('approval.request.decide', decision))
                .toMatchObject({ ok: false, error: { code: 'approval_context_unavailable' } });
            await waitFor(() => originProxy.entries().every(request => request.method !== 'GET'
                || request.path !== liveArtifactPath || request.endedAtMs !== null),
            { timeoutMs: 60_000, context: 'the approval invalidation read has drained' });
            failOriginReads = false;
            return { origin, artifactId, decision };
        }
        console.info('[live-cli-approval] Checking pre-claim receipt read failure');
        const { origin: receiptOutage, artifactId: receiptArtifactId, decision: receiptDecision } =
            await startApprovedOrigin('Unreadable receipt');
        const approvedReceipt = await fetchArtifactViaApi({ baseUrl: server.baseUrl, token: auth.token, artifactId: receiptArtifactId });
        // Repeated Approve writes no consent update. The first GET validates
        // delivery and the next comes from the live continuation before claim.
        readsUntilBeforeClaim = 2;
        beforeClaimRead = () => { throw new Error('Injected pre-claim receipt read outage'); };
        expect(await read('approval.request.decide', receiptDecision))
            .toMatchObject({ ok: true, data: { status: 'approved' } });
        const retiredReceipt = { code: 'approval_stale', details: { reason: 'live_invocation_unavailable' } };
        expect(JSON.parse((await receiptOutage.done).stdout))
            .toMatchObject({ ok: false, error: retiredReceipt });
        expect(originProxy.entries()).toContainEqual(expect.objectContaining({
            method: 'GET', path: liveArtifactPath, statusCode: 502, error: 'Injected pre-claim receipt read outage',
        }));
        expect((await read('approval.request.get', { artifactId: receiptArtifactId })).data)
            .toMatchObject({ request: { status: 'failed', execution: { effectAttempted: false, errorCode: 'approval_stale' } } });
        expect(await read('approval.request.decide', receiptDecision)).toMatchObject({ ok: false, error: retiredReceipt });
        const settledReceipt = await fetchArtifactViaApi({ baseUrl: server.baseUrl, token: auth.token, artifactId: receiptArtifactId });
        expect(settledReceipt.bodyVersion).toBe(approvedReceipt.bodyVersion + 1);

        console.info('[live-cli-approval] Checking abrupt retirement and cancellation');
        const { origin: abrupt, artifactId: abruptArtifactId, decision: abruptDecision } = await startApprovedOrigin('Abandoned secret');
        claimReached = false;
        originReadReached = false;
        const heldBeforeClaim = new Promise<void>(resolve => { releaseOriginRead = resolve; });
        readsUntilBeforeClaim = 2;
        beforeClaimRead = () => {
            originReadReached = true;
            return heldBeforeClaim;
        };
        expect(await read('approval.request.decide', abruptDecision)).toMatchObject({ ok: true, data: { status: 'approved' } });
        await waitFor(() => originReadReached, { timeoutMs: 60_000, context: 'abandoned origin is at its pre-claim read' });
        expect(abrupt.child.kill('SIGKILL')).toBe(true);
        await abrupt.done;
        expect(abrupt.child.signalCode).toBe('SIGKILL');
        releaseOriginRead();
        expect(claimReached).toBe(false);
        expect(await read('approval.request.decide', abruptDecision))
            .toMatchObject({ ok: false, error: { code: 'approval_context_unavailable' } });
        const abandoned = await read('approval.request.get', { artifactId: abruptArtifactId });
        expect(abandoned.data).toMatchObject({ request: { status: 'approved' } });
        expect(abandoned.data).not.toHaveProperty('request.execution');
        expect(await read('approval.request.decide', { artifactId: abruptArtifactId, decision: 'cancel' }))
            .toMatchObject({ ok: true, data: { status: 'failed', execution: { effectAttempted: false, errorCode: 'approval_canceled' } } });
        expect((await read('approval.request.get', { artifactId: abruptArtifactId })).data)
            .toMatchObject({ request: { status: 'failed', execution: { effectAttempted: false, errorCode: 'approval_canceled' } } });
        const inventory = await read('secrets.list', {});
        const { secrets } = z.object({ secrets: z.array(z.object({ name: z.string() })) }).parse(inventory.data);
        expect(secrets.map(secret => secret.name)).toEqual(['Live secret']);
    } finally {
        console.info('[live-cli-approval] Stopping fixture processes');
        releaseOriginRead();
        releaseClaim();
        await Promise.all([...children].map(child => new Promise<void>(resolve => {
            child.once('close', () => resolve());
            child.kill();
        })));
        await originProxy.stop();
        await server.stop();
    }
}, 240_000);
