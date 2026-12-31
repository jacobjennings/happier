import { expect, test } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { DEPLOYMENT_ENVIRONMENT_ARTIFACT_KIND_V1, DeploymentEnvironmentContentV1Schema } from '../../../../packages/deployment-protocol/src/index';
import { PluginManifestV2Schema } from '@happier-dev/protocol';
import { ExternalActionResponseEnvelopeV1Schema } from '@happier-dev/protocol/actions/externalActionApi';
import { PluginAvailabilityMaterializationsReadActionOutputV1Schema } from '@happier-dev/protocol/plugins/availability';
import { REGISTRY_ACTION_OUTPUT_SCHEMAS_V1 } from '@happier-dev/protocol/registries';
import { buildCurrentAccountStoredContentCompatibilityHttpHeaders } from '../../../../apps/cli/src/api/clientCompatibility/cliClientCompatibility';
import { createCredentialedAccountArtifactStore } from '../../../../apps/cli/src/api/artifacts/accountArtifactStore';
import { runWithServerHttpBaseUrl } from '../../../../apps/cli/src/api/client/serverHttpBaseUrl';
import { createLocalPathPluginDistributionIdentity, createPluginTrustRecord } from '../../../../apps/cli/src/plugins/store/install/trustIdentity';
import { createPluginRegistryStateStore } from '../../../../apps/cli/src/plugins/store/registry/currentState';
import { prepareOwnedImmutablePluginGeneration } from '../../../../apps/cli/src/plugins/store/registry/generationStore';
import { createPluginManifestV2Fixture } from '../../../../apps/cli/src/plugins/testkit/manifestV2Fixture';
import { createTestAuth } from '../../src/testkit/auth';
import { seedCliAuthForTestAccount } from '../../src/testkit/cliAuth';
import { startTestDaemon, type StartedDaemon } from '../../src/testkit/daemon/daemon';
import { startServerLight } from '../../src/testkit/process/serverLight';
import { startUiWeb, type StartedUiWeb } from '../../src/testkit/process/uiWeb';
import { createRunDirs } from '../../src/testkit/runDir';
import { buildAuthBootstrapStorageSnapshot } from '../../src/testkit/uiE2e/buildAuthBootstrapStorageSnapshot';
import { runCliJson } from '../../src/testkit/uiE2e/cliJson';
import { gotoDomContentLoadedWithRetries, waitForAuthenticatedRouteUi } from '../../src/testkit/uiE2e/pageNavigation';
import { installAuthBootstrapStorageSnapshot } from '../../src/testkit/uiE2e/readLegacyAuthSecretFromLocalStorage';
import { resolveCanonicalServerIdForUi } from '../../src/testkit/uiE2e/sessionFoldersDrag';

const run = createRunDirs({ runLabel: 'packaged-app-updates-browser' });
const pluginId = 'fixture.packaged-app-updates';
const sourceId = `${pluginId}/apps`;
const compose = { document: 'services:\n  web:\n    image: nginx:1\n', profiles: [], services: ['web'] };
const appIds = ['steady', 'changed', 'removed'] as const;

async function installSupplier(home: string, apps: readonly { itemId: string; title: string }[]) {
    const root = join(home, 'catalog');
    const manifestRelativePath = '.happier-plugin/plugin.json';
    const manifestPath = join(root, manifestRelativePath);
    await mkdir(dirname(manifestPath), { recursive: true });
    const manifest = createPluginManifestV2Fixture({ id: pluginId, version: '1.0.0', contributes: { registrySources: [
        { id: 'apps', title: 'Fixture catalog', format: 'happier-catalog', kinds: ['app'], packageContent: { path: 'apps.json' } },
    ] } });
    await writeFile(manifestPath, JSON.stringify(manifest));
    await writeFile(join(root, 'daemon.mjs'), 'export function activate() {}');
    await writeFile(join(root, 'apps.json'), JSON.stringify({ schemaVersion: 1, apps: apps.map(({ itemId, title }) => ({
        itemId, app: { schemaVersion: 1, title, compose, variables: [], generatedSecrets: [], domains: [], volumes: [] },
    })) }));
    const registry = createPluginRegistryStateStore({ happyHomeDir: home,
        // No daemon is running while the fixture catalogs are installed.
        runtimeLifecycle: { prepare: async () => ({ abort: async () => {}, adopt: async () => {} }) },
    });
    const distribution = await createLocalPathPluginDistributionIdentity(root);
    const createdAtMs = Date.now();
    const preparedGeneration = await prepareOwnedImmutablePluginGeneration({ paths: registry.paths,
        pluginId, sourceRootPath: root, manifestRelativePath, distribution, updatePolicy: 'allowed', createdAtMs,
    });
    try {
        const result = await registry.install({ pluginId, updatePolicy: 'allowed', optionalAccess: [], preparedGeneration,
            trust: createPluginTrustRecord({ pluginId, distribution, approvedAtMs: createdAtMs }),
            approvedAuthorityManifest: PluginManifestV2Schema.parse(manifest),
            catalogRecord: {
                source: { kind: 'path', locator: root, trustPolicy: 'local_trusted', installPolicy: 'link', resolvedPath: root, manifestPath },
                compatibility: { status: 'compatible', diagnostics: [] },
                install: { mode: 'link', manifestVersion: manifest.version, installedPath: null },
                state: { enabled: true },
            },
        });
        expect(result.status).toBe('committed');
    } finally {
        await preparedGeneration.cleanup();
    }
}

test('checks a selected Environment pin through its supplying Machine without deploying', async ({ page }) => {
    test.setTimeout(900_000);
    const testDir = run.testDir('browser');
    const server = await startServerLight({ testDir, dbProvider: 'sqlite',
        extraEnv: { HAPPIER_FEATURE_AUTH_LOGIN__KEY_CHALLENGE_ENABLED: '1' } });
    const db = new DatabaseSync(join(server.dataDir, 'happier-server-light.sqlite'));
    const daemons: StartedDaemon[] = [];
    let ui: StartedUiWeb | undefined;
    try {
        const auth = await createTestAuth(server.baseUrl);
        const serverIdentityId = await resolveCanonicalServerIdForUi(server.baseUrl);
        const headers = { Authorization: `Bearer ${auth.token}`, ...buildCurrentAccountStoredContentCompatibilityHttpHeaders() };
        const profile = await fetch(`${server.baseUrl}/v1/account/profile`, { headers });
        expect(profile.ok).toBe(true);
        const { id: accountId } = await profile.json() as { id: string };
        // Isolated fixture Account with no pre-existing content.
        db.prepare('UPDATE Account SET encryptionMode = ?, contentPublicKey = NULL, contentPublicKeySig = NULL WHERE id = ?').run('plain', accountId);
        const env = { ...process.env, HAPPIER_SERVER_URL: server.baseUrl, HAPPIER_WEBAPP_URL: server.baseUrl };
        const [controller, supplier] = await Promise.all(['controller', 'supplier'].map(async name => {
            const home = join(testDir, name);
            await installSupplier(home, appIds.map(itemId => ({ itemId, title: name })));
            const { machineId } = await seedCliAuthForTestAccount({ cliHome: home, serverUrl: server.baseUrl, auth, mode: 'tokenOnly' });
            return { home, machineId };
        }));
        const projectId = randomUUID();
        db.prepare('INSERT INTO ProjectSource (id, name, repository, audience, attachments, createdByAccountId, updatedAt) VALUES (?, ?, ?, ?, ?, ?, ?)')
            .run(projectId, 'Browser fixture', JSON.stringify({
                provider: { id: 'happier.scm.forge.github/github', kind: 'github', displayName: 'GitHub', baseUrl: 'https://github.com' },
                repository: { nameWithOwner: 'fixture/apps', cloneUrl: 'https://github.com/fixture/apps.git', visibility: 'private' },
                protocol: 'https',
            }), '[]', '[]', accountId, Date.now());
        const artifacts = createCredentialedAccountArtifactStore({ token: auth.token, encryption: null });
        const environments = new Map<string, string>();
        const cases = [
            { name: 'steady', itemId: 'steady', origin: supplier, outcome: 'Up to date' },
            { name: 'changed', itemId: 'changed', origin: supplier, outcome: 'Update available' },
            { name: 'controller', itemId: 'steady', origin: controller, outcome: 'Up to date' },
            { name: 'removed', itemId: 'removed', origin: supplier, outcome: 'Removed from registry' },
        ];
        const pins = await Promise.all(cases.map(async ({ name, itemId, origin }) => {
            const read = await runCliJson({ testDir, cliHomeDir: origin.home, serverUrl: server.baseUrl, webappUrl: server.baseUrl,
                env, label: `${name}-catalog-pin`, args: ['registries', 'items', 'read', '--input-json',
                    JSON.stringify({ kind: 'app', sourceId, itemId }), '--json'] });
            const { item } = REGISTRY_ACTION_OUTPUT_SCHEMAS_V1['registries.items.read'].parse(read.data);
            if (item.payload.kind !== 'app' || item.payload.state !== 'ready' || !item.summary.version) throw new Error('Expected a packaged pin');
            const ref = item.payload.ref;
            if (ref.kind !== 'packageContent') throw new Error('Expected a Machine materialization reference');
            return { name, itemId, version: item.summary.version, ref, machineId: origin.machineId };
        }));
        await installSupplier(supplier.home, [
            { itemId: 'steady', title: 'supplier' }, { itemId: 'changed', title: 'replacement' },
        ]);
        const starts = await Promise.allSettled([controller, supplier].map(async ({ home }) => {
            daemons.push(await startTestDaemon({ testDir: home, happyHomeDir: home, env }));
        }));
        for (const start of starts) if (start.status === 'rejected') throw start.reason;
        const expectedSupplies = [...new Set(pins.map(pin => `${pin.machineId}/${pin.ref.occurrenceId}`))].sort();
        await expect.poll(async () => {
            const response = await fetch(`${server.baseUrl}/v1/plugins/availability/materializations/read`, {
                method: 'POST', headers: { ...headers, 'content-type': 'application/json' }, body: '{}',
            });
            if (!response.ok) return [];
            const inventory = PluginAvailabilityMaterializationsReadActionOutputV1Schema.parse(await response.json());
            return inventory.snapshots.flatMap(snapshot => snapshot.materializations.filter(pkg => pkg.pluginId === pluginId && pkg.enabled)
                .map(pkg => `${snapshot.machineId}/${pkg.materializationId}`)).sort();
        }, { timeout: 120_000 }).toEqual(expectedSupplies);
        for (const { name, itemId, version, ref } of pins) {
            const definition = { kind: 'stored', contentRevision: 1, composeDigest: `sha256:${'0'.repeat(64)}` } as const;
            const content = DeploymentEnvironmentContentV1Schema.parse({ name, retainPreviousDeployments: 1,
                definition: { ...definition, ...compose }, bindings: [],
                template: { definition, services: compose.services, templateRef: { sourceId, itemId, version, ref } },
            });
            const artifact = await runWithServerHttpBaseUrl(server.baseUrl, () => artifacts.create({
                header: { kind: DEPLOYMENT_ENVIRONMENT_ARTIFACT_KIND_V1, title: name }, body: JSON.stringify(content),
            }));
            const id = randomUUID();
            db.prepare(`INSERT INTO DeploymentEnvironment
                (id, projectSourceId, createdByAccountId, controllerMachineId, protection, purpose, deployerMode,
                 contentArtifactId, contentHeaderVersion, contentBodyVersion, updatedAt) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
                .run(id, projectId, accountId, controller.machineId, 'nonProduction', 'standard', 'managers',
                    artifact.artifactId, artifact.revision.headerVersion, artifact.revision.bodyVersion, Date.now());
            environments.set(name, id);
        }

        const storageScope = `e2e-packaged-app-${run.runId}`;
        ui = await startUiWeb({ testDir, env: { ...env, EXPO_PUBLIC_HAPPY_SERVER_URL: server.baseUrl,
            EXPO_PUBLIC_HAPPY_STORAGE_SCOPE: storageScope, HAPPIER_E2E_UI_WEB_MODE: 'metro' } });
        await installAuthBootstrapStorageSnapshot(page, buildAuthBootstrapStorageSnapshot({
            serverUrl: server.baseUrl, serverIdentityId, auth, mode: 'tokenOnly', storageScope,
        }));
        const url = `${ui.baseUrl}/settings/updates`;
        await gotoDomContentLoadedWithRetries(page, url);
        const field = page.getByTestId('packaged-app-updates.environment-id');
        const open = page.getByTestId('packaged-app-updates.open');
        const check = page.getByTestId('packaged-app-updates.check');
        const status = page.getByTestId('packaged-app-updates.status');
        const updateUrl = `${server.baseUrl}/v1/actions/registries.updates.check`;
        const checkedInputs: unknown[] = [];
        page.on('request', request => {
            if (request.url() === updateUrl && request.method() === 'POST') checkedInputs.push(request.postDataJSON());
        });
        await waitForAuthenticatedRouteUi({ page, expectedPathname: '/settings/updates', requiredTestIds: ['updates-screen'], timeoutMs: 180_000 });

        for (const { name, origin, outcome } of cases) {
            const id = environments.get(name)!;
            await field.fill(id);
            await open.click();
            await expect(page.getByTestId('packaged-app-updates.selection')).toContainText(name);
            const before = checkedInputs.length;
            if (name === 'steady') {
                // Authenticated route readiness can precede the browser's Machine projection.
                await expect.poll(async () => {
                    await check.click();
                    await expect(check).toBeEnabled();
                    return checkedInputs.length > before || await status.textContent() !== 'Bring a machine online to browse this registry.';
                }, { timeout: 120_000 }).toBe(true);
            } else {
                await check.click();
            }
            await expect(status).toHaveText(outcome);
            const [input] = checkedInputs.slice(before);
            expect(checkedInputs).toHaveLength(before + 1);
            expect(input).toMatchObject({
                target: { kind: 'machine', machineId: origin.machineId },
                input: { kind: 'app', environments: [{ environmentId: id, expectedRevision: 1 }] },
            });
        }
        let checked = false;
        const reportFailedRetry: Parameters<typeof page.route>[1] = async route => {
            if (route.request().method() !== 'POST') return route.fallback();
            const response = await route.fetch();
            const envelope = ExternalActionResponseEnvelopeV1Schema.parse(await response.json());
            const execution = checked
                ? { ok: false, errorCode: 'project_transport_unavailable', error: 'project_transport_unavailable' }
                : { ok: true, result: { checkedAt: Date.now(), results: [{ kind: 'app', key: environments.get('removed')!,
                    upstream: { state: 'unchecked', reason: { state: 'invalid_source' } } }] } };
            checked = true;
            await route.fulfill({ response, json: ExternalActionResponseEnvelopeV1Schema.parse({ ...envelope, execution }) });
        };
        await page.route(updateUrl, reportFailedRetry);
        await check.click();
        await expect(status).toHaveText('This registry could not be read.');
        await check.click();
        await expect(status).toHaveText('Couldn’t check this app.');
        await page.unroute(updateUrl, reportFailedRetry);

        db.prepare('UPDATE DeploymentEnvironment SET revision = 2 WHERE id = ?').run(environments.get('removed')!);
        const staleResponse = page.waitForResponse(r => r.url() === updateUrl && r.request().method() === 'POST');
        await check.click();
        expect(ExternalActionResponseEnvelopeV1Schema.parse(await (await staleResponse).json()).execution)
            .toMatchObject({ ok: false, errorCode: 'deployment_conflict' });
        await expect(status).toHaveText('This Environment changed. Open it again.');
        expect(db.prepare('SELECT COUNT(*) AS count FROM Deployment').get()).toMatchObject({ count: 0 });
    } finally {
        db.close();
        await Promise.allSettled([ui?.stop(), ...daemons.map(daemon => daemon.stop())]);
        await server.stop();
    }
});
