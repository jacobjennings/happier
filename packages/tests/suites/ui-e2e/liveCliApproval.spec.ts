import { expect, test } from '@playwright/test';
import { spawn } from 'node:child_process';
import { join } from 'node:path';
import { z } from 'zod';

import { upsertEncryptedAccountSettingsV2 } from '../../src/testkit/accountSettings';
import {
    decodeEncryptedArtifactJsonBase64ForCliAccessKey,
    fetchArtifactViaApi,
    listArtifactsViaApi,
} from '../../src/testkit/artifactApi';
import { createTestAuth } from '../../src/testkit/auth';
import { accountScopedCryptoMaterialFromCliAccessKey, readCliAccessKey } from '../../src/testkit/cliAccessKey';
import { seedCliAuthForTestAccount } from '../../src/testkit/cliAuth';
import { startHttpRequestRecordingProxy } from '../../src/testkit/httpRequestRecordingProxy';
import { resolveCliTestLaunchSpec } from '../../src/testkit/process/cliLaunchSpec';
import { startServerLight } from '../../src/testkit/process/serverLight';
import { resolveUiWebBeforeAllTimeoutMs, startUiWeb } from '../../src/testkit/process/uiWeb';
import { createRunDirs } from '../../src/testkit/runDir';
import { buildAuthBootstrapStorageSnapshot } from '../../src/testkit/uiE2e/buildAuthBootstrapStorageSnapshot';
import { gotoDomContentLoadedWithRetries, normalizeLoopbackBaseUrl } from '../../src/testkit/uiE2e/pageNavigation';
import { installAuthBootstrapStorageSnapshot } from '../../src/testkit/uiE2e/readLegacyAuthSecretFromLocalStorage';
import { resolveCanonicalServerIdForUi } from '../../src/testkit/uiE2e/sessionFoldersDrag';

const run = createRunDirs({ runLabel: 'live-cli-approval-browser' });
const storageScope = `e2e-live-cli-approval-${run.runId}`;
type CliResult = { code: number | null; stdout: string; stderr: string };

const approvalBody = z.object({
    actionId: z.literal('secrets.create'),
    actionArgs: z.object({ name: z.string() }),
    approval: z.object({ flow: z.literal('blocking') }),
    status: z.string(),
    execution: z.object({
        ok: z.boolean(),
        errorCode: z.string().optional(),
        effectAttempted: z.boolean().optional(),
        details: z.unknown().optional(),
    }).optional(),
});

test('recovers and cancels unclaimed standalone CLI approvals from the Inbox', async ({ page }) => {
    test.setTimeout(resolveUiWebBeforeAllTimeoutMs(process.env) + 240_000);
    const testDir = run.testDir('account-approval');
    const server = await startServerLight({ testDir, dbProvider: 'sqlite' });
    const children = new Map<ReturnType<typeof spawn>, Promise<CliResult>>();
    let ui: Awaited<ReturnType<typeof startUiWeb>> | undefined;
    let originProxy: Awaited<ReturnType<typeof startHttpRequestRecordingProxy>> | undefined;
    let claimPath: string | undefined;
    let claimCommitted = false;
    let releaseClaim = () => {};
    const heldClaim = new Promise<void>(resolve => { releaseClaim = resolve; });
    try {
        const proxy = originProxy = await startHttpRequestRecordingProxy({
            targetBaseUrl: server.baseUrl,
            beforeForwardResponse: async request => {
                if (request.method !== 'POST' || request.path !== claimPath || request.statusCode !== 200 || claimCommitted) return;
                claimCommitted = true;
                await heldClaim;
            },
        });
        const [auth, serverIdentityId] = await Promise.all([
            createTestAuth(server.baseUrl),
            resolveCanonicalServerIdForUi(server.baseUrl),
        ]);
        const cliHome = join(testDir, 'cli-home');
        await seedCliAuthForTestAccount({ cliHome, serverUrl: proxy.baseUrl, auth, mode: 'dataKey' });
        const cliAccessKey = await readCliAccessKey(cliHome);
        if (!cliAccessKey) throw new Error('Missing fixture CLI credentials');

        const account = { baseUrl: server.baseUrl, token: auth.token };
        await upsertEncryptedAccountSettingsV2({
            ...account,
            material: accountScopedCryptoMaterialFromCliAccessKey(cliAccessKey),
            settings: { actionsSettingsV1: { v: 1, actions: {
                'secrets.create': { approvalRequiredSurfaces: ['cli'] },
            } } },
        });
        await installAuthBootstrapStorageSnapshot(page, buildAuthBootstrapStorageSnapshot({
            serverUrl: server.baseUrl, auth, mode: 'dataKey', storageScope, serverIdentityId,
        }));
        ui = await startUiWeb({
            testDir,
            env: {
                ...process.env,
                EXPO_PUBLIC_HAPPY_SERVER_URL: server.baseUrl,
                EXPO_PUBLIC_HAPPY_STORAGE_SCOPE: storageScope,
            },
        });
        const uiBaseUrl = normalizeLoopbackBaseUrl(ui.baseUrl);
        const env = {
            ...process.env, CI: '1', HAPPIER_HOME_DIR: cliHome, HAPPIER_SERVER_URL: proxy.baseUrl,
            HAPPIER_CLI_PRESENT_USER: 'allowed', HAPPIER_SOCKET_TRANSPORTS: 'websocket',
        };
        const launch = await resolveCliTestLaunchSpec({ testDir, env }, {
            snapshotDir: join(testDir, 'cli-source'), preferSourceEntrypoint: true,
        });
        function invoke(args: string[], stdin?: string) {
            const child = spawn(launch.command, [...launch.args, ...args, '--json'], {
                cwd: launch.cwd, env: { ...env, ...launch.env }, stdio: 'pipe',
            });
            let stdout = '';
            let stderr = '';
            child.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk; });
            child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
            const done = new Promise<CliResult>((resolve, reject) => {
                child.once('error', reject);
                child.once('close', code => {
                    children.delete(child);
                    resolve({ code, stdout, stderr });
                });
            });
            children.set(child, done);
            void done.catch(() => {});
            child.stdin.end(stdin);
            return { child, done };
        }

        const readApproval = async (artifactId: string) => {
            const artifact = await fetchArtifactViaApi({ ...account, artifactId });
            const envelope = decodeEncryptedArtifactJsonBase64ForCliAccessKey<{ body: string }>({
                encryptedJsonBase64: artifact.body, dataEncryptionKeyBase64: artifact.dataEncryptionKey, cliAccessKey,
            });
            if (!envelope) throw new Error('Could not decrypt the approval Artifact');
            return { ...approvalBody.parse(JSON.parse(envelope.body)), bodyVersion: artifact.bodyVersion };
        };

        const liveName = 'Browser live secret';
        const abandonedName = 'Browser abandoned secret';
        const retiredName = 'Browser retired secret';
        const live = invoke(['secrets', 'create', liveName, '--kind', 'token'], 'fixture-live-value');
        const abandoned = invoke(['secrets', 'create', abandonedName, '--kind', 'token'], 'fixture-abandoned-value');
        const retired = invoke(['secrets', 'create', retiredName, '--kind', 'token'], 'fixture-retired-value');

        const ids = new Map<string, string>();
        await expect.poll(async () => {
            ids.clear();
            const artifacts = await listArtifactsViaApi(account);
            for (const artifact of artifacts) {
                const header = decodeEncryptedArtifactJsonBase64ForCliAccessKey<{ kind?: string; actionId?: string }>({
                    encryptedJsonBase64: artifact.header, dataEncryptionKeyBase64: artifact.dataEncryptionKey, cliAccessKey,
                });
                if (header?.kind !== 'approval_request.v1' || header.actionId !== 'secrets.create') continue;
                const request = await readApproval(artifact.id);
                if (request.status === 'open') ids.set(request.actionArgs.name, artifact.id);
            }
            return [...ids.keys()].sort();
        }, { timeout: 60_000 }).toEqual([abandonedName, liveName, retiredName]);

        async function openApproval(name: string) {
            const id = ids.get(name);
            if (!id) throw new Error(`Missing approval for ${name}`);
            await gotoDomContentLoadedWithRetries(page, `${uiBaseUrl}/inbox/approvals/${encodeURIComponent(id)}?happier_hmr=0`, 120_000);
            await expect(page.getByTestId('approvals.approve')).toBeEnabled({ timeout: 120_000 });
            return id;
        }

        const approve = page.getByTestId('approvals.approve');
        const retry = page.getByTestId('approvals.retry');
        const cancel = page.getByTestId('approvals.cancel');
        const reject = page.getByTestId('approvals.reject');
        const status = page.getByTestId('approvals.status');
        const liveId = await openApproval(liveName);
        const liveArtifactPath = `/v1/artifacts/${encodeURIComponent(liveId)}`;
        const completedOriginReads = () => proxy.count(request => request.method === 'GET'
            && request.path === liveArtifactPath && request.endedAtMs !== null && request.statusCode === 200);
        // The connect-triggered read follows the initial read and route registration.
        await expect.poll(completedOriginReads, { timeout: 60_000 }).toBeGreaterThanOrEqual(2);
        const rejectedUpgrades = () => proxy.count(request => request.upgraded && request.statusCode === 503);
        proxy.setWebSocketAvailable(false);
        await expect.poll(rejectedUpgrades, { timeout: 60_000 }).toBeGreaterThan(0);

        async function approveWhileDisconnected(artifactId: string) {
            await approve.click();
            await expect.poll(async () => (await readApproval(artifactId)).status, { timeout: 60_000 }).toBe('approved');
            expect(await readApproval(artifactId)).not.toHaveProperty('execution');
            await page.getByRole('button', { name: 'OK', exact: true }).click();
            await expect(retry).toBeEnabled();
            await expect(cancel).toBeEnabled();
            await expect(reject).toHaveCount(0);
        }
        await approveWhileDisconnected(liveId);
        const unclaimed = await readApproval(liveId);
        expect(live.child.exitCode).toBeNull();
        expect(live.child.signalCode).toBeNull();

        const abandonedId = await openApproval(abandonedName);
        await approveWhileDisconnected(abandonedId);
        await cancel.click();
        await expect.poll(() => readApproval(abandonedId), { timeout: 60_000 }).toMatchObject({
            status: 'failed', execution: { errorCode: 'approval_canceled', effectAttempted: false },
        });
        await expect(status).toContainText('Canceled');
        await expect(retry).toHaveCount(0);
        await expect(cancel).toHaveCount(0);
        await expect(page.getByRole('button', { name: 'OK', exact: true })).toHaveCount(0);

        await gotoDomContentLoadedWithRetries(page, `${uiBaseUrl}/inbox/approvals/${encodeURIComponent(liveId)}?happier_hmr=0`, 120_000);
        await expect(retry).toBeEnabled({ timeout: 120_000 });
        claimPath = liveArtifactPath;
        const readsBeforeReconnect = completedOriginReads();
        proxy.setWebSocketAvailable(true);
        await expect.poll(completedOriginReads, { timeout: 60_000 }).toBeGreaterThan(readsBeforeReconnect);
        await retry.click();
        await expect.poll(() => claimCommitted, { timeout: 60_000 }).toBe(true);
        const claimed = await readApproval(liveId);
        expect(claimed.status).toBe('executing');
        expect(claimed.bodyVersion).toBe(unclaimed.bodyVersion + 1);
        expect(claimed).not.toHaveProperty('execution');
        await expect(status).toContainText('Executing');
        await expect(retry).toHaveCount(0);
        await expect(cancel).toHaveCount(0);
        releaseClaim();

        await expect.poll(async () => (await readApproval(liveId)).status, { timeout: 60_000 }).toBe('executed');
        expect(await readApproval(liveId)).toMatchObject({
            bodyVersion: claimed.bodyVersion + 1, execution: { ok: true },
        });
        await expect(status).toContainText('Executed');
        await expect(retry).toHaveCount(0);
        await expect(cancel).toHaveCount(0);
        const completed = await live.done;
        expect(completed.code, completed.stderr).toBe(0);
        expect(JSON.parse(completed.stdout)).toMatchObject({ ok: true });
        const canceled = await abandoned.done;
        expect(JSON.parse(canceled.stdout)).toMatchObject({ ok: false, error: { code: 'approval_canceled' } });

        const retiredId = await openApproval(retiredName);
        expect((await readApproval(retiredId)).status).toBe('open');
        expect(retired.child.kill()).toBe(true);
        await retired.done;
        expect(await readApproval(retiredId)).toMatchObject({
            status: 'canceled',
        });
        expect(await readApproval(retiredId)).not.toHaveProperty('execution');
        await expect(page.getByTestId('approvals.approve')).toHaveCount(0);

        const listed = await invoke(['actions', 'invoke', 'secrets.list', '--input-json', '{}']).done;
        expect(listed.code, listed.stderr).toBe(0);
        expect(JSON.parse(listed.stdout)).toMatchObject({
            ok: true, data: { secrets: [{ name: liveName, kind: 'token' }] },
        });
    } finally {
        releaseClaim();
        for (const child of children.keys()) child.kill();
        try {
            await Promise.allSettled(children.values());
            await ui?.stop();
        } finally {
            try {
                await originProxy?.stop();
            } finally {
                await server.stop();
            }
        }
    }
});
