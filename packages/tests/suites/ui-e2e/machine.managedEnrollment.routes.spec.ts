import { expect, test } from '@playwright/test';
import { join } from 'node:path';

import { managedMachineActionEndpointPathV1 } from '@happier-dev/protocol/machines/managed/actionsV1';
import { ManagedMachineV1Schema } from '@happier-dev/protocol/machines/managed/managedMachineV1';

import { createTestAuth } from '../../src/testkit/auth';
import { seedCliAuthForTestAccount } from '../../src/testkit/cliAuth';
import { startTestDaemon } from '../../src/testkit/daemon/daemon';
import { startServerLight } from '../../src/testkit/process/serverLight';
import { resolveUiWebBeforeAllTimeoutMs, startUiWeb } from '../../src/testkit/process/uiWeb';
import { createRunDirs } from '../../src/testkit/runDir';
import { appendBrowserDiagnostics, collectBrowserDiagnostics } from '../../src/testkit/uiE2e/browserDiagnostics';
import { buildAuthBootstrapStorageSnapshot } from '../../src/testkit/uiE2e/buildAuthBootstrapStorageSnapshot';
import { gotoDomContentLoadedWithRetries, normalizeLoopbackBaseUrl, waitForAuthenticatedHomeUi } from '../../src/testkit/uiE2e/pageNavigation';
import { installAuthBootstrapStorageSnapshot } from '../../src/testkit/uiE2e/readLegacyAuthSecretFromLocalStorage';
import { resolveCanonicalServerIdForUi } from '../../src/testkit/uiE2e/sessionFoldersDrag';

test('opens enrolled Machines and keeps ended managed creations on their saved detail', async ({ page }) => {
    test.setTimeout(resolveUiWebBeforeAllTimeoutMs(process.env) + 420_000);
    const browserDiagnostics = collectBrowserDiagnostics({ page });
    const run = createRunDirs({ runLabel: 'managed-enrollment-routes' });
    const testDir = run.testDir('managed-enrollment-routes');
    const cliHome = join(testDir, 'cli-home');
    const storageScope = `managed-enrollment-routes-${run.runId}`;
    const server = await startServerLight({ testDir, dbProvider: 'sqlite' });
    let ui: Awaited<ReturnType<typeof startUiWeb>> | undefined;
    let daemon: Awaited<ReturnType<typeof startTestDaemon>> | undefined;

    try {
        const [auth, homeId] = await Promise.all([
            createTestAuth(server.baseUrl),
            resolveCanonicalServerIdForUi(server.baseUrl),
        ]);
        const { machineId } = await seedCliAuthForTestAccount({ cliHome, serverUrl: server.baseUrl, auth, mode: 'dataKey' });
        await installAuthBootstrapStorageSnapshot(page, buildAuthBootstrapStorageSnapshot({
            serverUrl: server.baseUrl, auth, mode: 'dataKey', storageScope, serverIdentityId: homeId,
        }));
        ui = await startUiWeb({ testDir, env: {
            ...process.env,
            EXPO_PUBLIC_HAPPY_SERVER_URL: server.baseUrl,
            EXPO_PUBLIC_HAPPY_STORAGE_SCOPE: storageScope,
        } });
        const uiBaseUrl = normalizeLoopbackBaseUrl(ui.baseUrl);
        daemon = await startTestDaemon({ testDir, happyHomeDir: cliHome, env: {
            ...process.env,
            HAPPIER_HOME_DIR: cliHome,
            HAPPIER_SERVER_URL: server.baseUrl,
            HAPPIER_WEBAPP_URL: uiBaseUrl,
            HAPPIER_DISABLE_CAFFEINATE: '1',
            HAPPIER_VARIANT: 'dev',
            HAPPIER_E2E_PROVIDER_USE_CLI_SOURCE_ENTRYPOINT: '1',
        } });

        // The browser uses the real App and Machine registration. Only the Home's
        // managed inventory and detail responses are fixtures.
        const provider = { pluginId: 'custom.provisioner', localId: 'native' };
        const enrolled = ManagedMachineV1Schema.parse({
            id: 'managed-guest', homeId, custodianAccountId: 'fixture-account',
            controller: { machineId, installationId: 'fixture-controller' },
            launch: { provider, schemaVersion: 1, name: 'Scheduled managed guest', choices: {} },
            resource: { contributionRef: provider, schemaVersion: 1, value: { id: 'guest' } },
            allocation: 'bound', creationState: 'active', enrolledMachineId: machineId,
            desired: 'start', desiredWhen: 'now', intentRevision: 1,
            retention: { kind: 'until-delete' }, wakeOnAcceptedMessage: false,
        });
        let managed = enrolled;
        const headers = { 'access-control-allow-origin': uiBaseUrl, 'cache-control': 'no-store' };
        await page.route(`**${managedMachineActionEndpointPathV1('machines.managed.list')}`, route =>
            route.request().method() === 'POST' ? route.fulfill({ headers, json: { machines: [managed] } }) : route.fallback());
        await page.route(`**${managedMachineActionEndpointPathV1('machines.managed.get')}`, route =>
            route.request().method() === 'POST' ? route.fulfill({ headers, json: managed }) : route.fallback());

        await gotoDomContentLoadedWithRetries(page, uiBaseUrl);
        await waitForAuthenticatedHomeUi({ page, timeoutMs: 180_000 });
        const machinePath = `/machines/${encodeURIComponent(machineId)}`;
        const managedPath = `/machines/managed/${enrolled.id}`;
        const managedUrl = `${uiBaseUrl}${managedPath}?serverId=${encodeURIComponent(homeId)}`;
        const machineUrl = `${uiBaseUrl}${machinePath}?serverId=${encodeURIComponent(homeId)}`;
        const creationState = page.getByTestId('managed-machine.detail').getByTestId('managed-machine.progress');
        const machineHeader = page.getByTestId('machine-detail-header');

        await gotoDomContentLoadedWithRetries(page, managedUrl);
        await expect(page.getByTestId('machine-detail-managed-mark'), 'the live enrollment opens the Machine page').toBeVisible({ timeout: 60_000 });
        await expect(page).toHaveURL(url => url.pathname === machinePath);

        managed = ManagedMachineV1Schema.parse({
            ...enrolled,
            allocation: 'confirmed-absent',
            observation: { availability: 'absent', observedAt: Date.now() },
        });
        await gotoDomContentLoadedWithRetries(page, machineUrl);
        await expect(creationState, 'the former Machine link loads the ended creation').toBeVisible({ timeout: 60_000 });
        await expect(page).toHaveURL(url => url.pathname === managedPath);
        await expect(machineHeader).toHaveCount(0);

        managed = ManagedMachineV1Schema.parse({
            ...managed, creationState: 'retired', enrolledMachineId: undefined,
        });
        await gotoDomContentLoadedWithRetries(page, managedUrl);
        await expect(creationState, 'the retired creation loads directly').toBeVisible({ timeout: 60_000 });
        await expect(page).toHaveURL(url => url.pathname === managedPath);
        await expect(machineHeader).toHaveCount(0);

        managed = ManagedMachineV1Schema.parse({
            ...enrolled, enrolledMachineId: undefined,
            resource: { contributionRef: provider, schemaVersion: 1, value: { id: 'replacement-guest' } },
        });
        await gotoDomContentLoadedWithRetries(page, managedUrl);
        await expect(creationState, 'the replacement loads on the creation detail until it enrolls').toBeVisible({ timeout: 60_000 });
        await expect(page).toHaveURL(url => url.pathname === managedPath);
        await expect(machineHeader).toHaveCount(0);
    } catch (error) {
        throw appendBrowserDiagnostics(error, browserDiagnostics());
    } finally {
        try {
            const stopped = await Promise.allSettled([daemon?.stop(), ui?.stop()]);
            for (const result of stopped) if (result.status === 'rejected') throw result.reason;
        } finally {
            await server.stop();
        }
    }
});
