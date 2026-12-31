import { expect, test } from '@playwright/test';
import { writeFile } from 'node:fs/promises';
import { delimiter, join } from 'node:path';

import { MANAGED_SERVICE_NATIVE_LOG_PAGE_BYTES } from '../../../../apps/cli/src/plugins/runtime/invocation/services/managedServiceNativeLogBudget';
import { createSystemdJournalFile } from '../../../plugins/machine-services/src/testkit/systemdJournalFile';
import { createTestAuth } from '../../src/testkit/auth';
import { seedCliAuthForTestAccount } from '../../src/testkit/cliAuth';
import { startTestDaemon } from '../../src/testkit/daemon/daemon';
import { startServerLight } from '../../src/testkit/process/serverLight';
import { resolveUiWebBeforeAllTimeoutMs, startExistingUiWebExport, startUiWeb } from '../../src/testkit/process/uiWeb';
import { createRunDirs } from '../../src/testkit/runDir';
import { buildAuthBootstrapStorageSnapshot } from '../../src/testkit/uiE2e/buildAuthBootstrapStorageSnapshot';
import { gotoDomContentLoadedWithRetries, normalizeLoopbackBaseUrl, waitForAuthenticatedHomeUi } from '../../src/testkit/uiE2e/pageNavigation';
import { installAuthBootstrapStorageSnapshot } from '../../src/testkit/uiE2e/readLegacyAuthSecretFromLocalStorage';
import { resolveCanonicalServerIdForUi } from '../../src/testkit/uiE2e/sessionFoldersDrag';

test.skip(process.env.HAPPIER_TEST_SYSTEMD_JOURNAL !== '1', 'Requires the scheduled Linux journal host');

test('follows a large native journal across append and source replacement', async ({ page }) => {
    test.setTimeout(resolveUiWebBeforeAllTimeoutMs(process.env) + 420_000);
    const run = createRunDirs({ runLabel: 'machine-services-journal' });
    const testDir = run.testDir('journal-follow');
    const cliHome = join(testDir, 'cli-home');
    const storageScope = `machine-services-journal-${run.runId}`;
    const journal = createSystemdJournalFile(MANAGED_SERVICE_NATIVE_LOG_PAGE_BYTES);
    let server: Awaited<ReturnType<typeof startServerLight>> | undefined;
    let ui: Awaited<ReturnType<typeof startUiWeb>> | undefined;
    let daemon: Awaited<ReturnType<typeof startTestDaemon>> | undefined;

    try {
        // Restrict discovery to the synthetic unit and route the real journalctl to its private file.
        const journalArgument = `--file=${journal.file}`.replaceAll("'", "'\"'\"'");
        await Promise.all([
            writeFile(join(journal.directory, 'journalctl'), `#!/bin/sh\nexec /usr/bin/journalctl '${journalArgument}' "$@"\n`, { mode: 0o700 }),
            writeFile(join(journal.directory, 'systemctl'), `#!/bin/sh
if [ "$1" = --user ]; then
    exit 0
fi
case "$2" in
    list-units) printf '%s\\n' '${journal.unit} loaded active running' ;;
    show) printf '%s\\n' LoadState=loaded ActiveState=active SubState=running ;;
    *) exit 1 ;;
esac
`, { mode: 0o700 }),
        ]);
        server = await startServerLight({ testDir, dbProvider: 'sqlite' });
        const [auth, serverIdentityId] = await Promise.all([
            createTestAuth(server.baseUrl),
            resolveCanonicalServerIdForUi(server.baseUrl),
        ]);
        const { machineId } = await seedCliAuthForTestAccount({ cliHome, serverUrl: server.baseUrl, auth, mode: 'dataKey' });
        await installAuthBootstrapStorageSnapshot(page, buildAuthBootstrapStorageSnapshot({
            serverUrl: server.baseUrl, auth, mode: 'dataKey', storageScope, serverIdentityId,
        }));
        const uiEnv = {
            ...process.env,
            EXPO_PUBLIC_HAPPY_SERVER_URL: server.baseUrl,
            EXPO_PUBLIC_HAPPY_STORAGE_SCOPE: storageScope,
        };
        const existingUiDistDir = process.env.HAPPIER_E2E_UI_WEB_EXISTING_DIST_DIR?.trim();
        ui = existingUiDistDir
            ? await startExistingUiWebExport({ testDir, env: uiEnv, distDir: existingUiDistDir })
            : await startUiWeb({ testDir, env: uiEnv });
        const uiBaseUrl = normalizeLoopbackBaseUrl(ui.baseUrl);
        daemon = await startTestDaemon({ testDir, happyHomeDir: cliHome, env: {
            ...process.env,
            PATH: [journal.directory, process.env.PATH ?? ''].filter(Boolean).join(delimiter),
            HAPPIER_HOME_DIR: cliHome,
            HAPPIER_SERVER_URL: server.baseUrl,
            HAPPIER_WEBAPP_URL: uiBaseUrl,
            HAPPIER_DISABLE_CAFFEINATE: '1',
            HAPPIER_VARIANT: 'dev',
            HAPPIER_E2E_PROVIDER_USE_CLI_SOURCE_ENTRYPOINT: '1',
        } });

        await gotoDomContentLoadedWithRetries(page, uiBaseUrl);
        await waitForAuthenticatedHomeUi({ page, timeoutMs: 180_000 });
        await gotoDomContentLoadedWithRetries(page, `${uiBaseUrl}/machine/${encodeURIComponent(machineId)}`);
        await page.getByTestId('machine-page-tab:services').click({ timeout: 120_000 });
        const service = page.getByText(journal.unit, { exact: true });
        await service.click({ timeout: 60_000 });
        const log = page.getByTestId('machine-service-log-content');
        await expect(log).toContainText('entry 23:', { timeout: 60_000 });
        await expect(log).not.toContainText('oldest journal line');

        const appended = 'loaded daemon appended after the native page boundary';
        journal.append(appended);
        await expect(log).toContainText(appended, { timeout: 60_000 });
        // The first change may have been picked up while the watch was opening.
        const followed = 'loaded daemon followed a second append on the same source';
        journal.append(followed);
        await expect(log).toContainText(followed, { timeout: 60_000 });
        console.log(`Machine Services rendered both appends: ${appended}; ${followed}`);

        const replacement = 'replacement native journal line';
        journal.replace(replacement);
        await expect(page.getByText(/This source changed\. Review it, then open again\./u)).toBeVisible({ timeout: 60_000 });
        await expect(log).toHaveCount(0);
        await page.getByTestId('machine-service-logs-back').click();
        await service.click();
        await expect(log).toHaveText(replacement, { timeout: 60_000 });
        console.log(`Machine Services settled the old source and reopened: ${replacement}`);
    } finally {
        try {
            const stopped = await Promise.allSettled([daemon?.stop(), ui?.stop()]);
            for (const result of stopped) if (result.status === 'rejected') throw result.reason;
        } finally {
            try { await server?.stop(); } finally { journal.dispose(); }
        }
    }
});
