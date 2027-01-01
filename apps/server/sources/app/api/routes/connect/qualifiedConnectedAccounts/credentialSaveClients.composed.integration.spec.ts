import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import tweetnacl from 'tweetnacl';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
    QualifiedConnectedAccountCredentialSnapshotV4Schema,
    QualifiedConnectedAccountRefSchema,
    encodeQualifiedConnectedAccountV4StructuredQueryValue,
    sameQualifiedConnectedAccountRef,
} from '@happier-dev/protocol';
import { CONNECTED_SERVICE_CONFIGURATION_ACTION_OUTPUT_SCHEMAS_V1 } from '@happier-dev/protocol/connect/configurationActionsV1';
import { PluginConnectedAccountDescriptorContributionV2Schema } from '@happier-dev/protocol/connect/plugin-connected-account-authentication-v2';
import { parseQualifiedConnectedAccountCredentialPlaintextV1 } from '@happier-dev/protocol/connect/legacyConnectedServiceCompatibility';
import { parseSavedSecretRefV1 } from '@happier-dev/protocol/account/settings/savedSecretReferenceV1';
import { openSavedSecretResourceStoredContentV1 } from '@happier-dev/protocol/account/settings/savedSecretResourceContentV1';
import { openEncryptedDataKeyEnvelopeV1 } from '@happier-dev/protocol/crypto/encryptedDataKeyEnvelopeV1';
import { listSavedSecretResourceMaterialsForAccountInTx } from '@/app/account/savedSecrets/savedSecretResourceService';
import { inTx } from '@/storage/inTx';
import { openQualifiedConnectedAccountContentEnvelope } from '@happier-dev/protocol/connect/qualifiedConnectedAccountContentEnvelope';
import { deriveAccountMachineKeyFromRecoverySecret, sealAccountScopedBlobCiphertext } from '@happier-dev/protocol/crypto/accountScopedCipher';
import { AccountProfileSchema } from '@happier-dev/protocol/account/profile';
import { ConnectedAccountUiProjectionEntryV1Schema } from '@happier-dev/protocol/connect/connectedAccountUiProjectionV1';
import { auth } from '@/app/auth/auth';
import { db } from '@/storage/db';
import { createLightSqliteHarness, type LightSqliteHarness } from '@/testkit/lightSqliteHarness';
import { createSignedAccountContentBinding } from '@/testkit/accountEncryption';
import { withAuthenticatedTestApp } from '../../../testkit/sqliteFastify';
import { registerAccountEncryptionRoutes } from '../../account/registerAccountEncryptionRoutes';
import { registerSavedSecretResourceRoutes } from '../../account/registerSavedSecretResourceRoutes';
import { registerAccountSettingsRoutes } from '../../account/registerAccountSettingsRoutes';
import { registerQualifiedConnectedAccountCredentialRoutesV4 } from './registerQualifiedConnectedAccountCredentialRoutesV4';
import { handleActionsCommand } from '../../../../../../../cli/src/cli/commands/actions';
import { reloadConfiguration } from '../../../../../../../cli/src/configuration';
import {
    clearDaemonStateForTestTeardown,
    readStoredCredentialsForServerId,
    writeDaemonState,
    writeStoredCredentialsForServerId,
} from '../../../../../../../cli/src/persistence';
import { createDaemonControlApp } from '../../../../../../../cli/src/daemon/controlServer';
import { createDaemonExternalActionTargetResolver } from '../../../../../../../cli/src/daemon/externalActions/daemonExternalActionTargetResolver';
import { SIGNED_ROOT_ACTION_EXECUTE_PATH } from '../../../../../../../cli/src/daemon/externalActions/signedRootActionControl';
import { createCliActionExecutorFromCredentials } from '../../../../../../../cli/src/session/actions/createCliActionExecutorFromCredentials';
import { seedTestServerProfile } from '../../../../../../../cli/src/testkit/serverProfiles';
import { createResolvedContributionRegistry } from '../../../../../../../cli/src/plugins/projection/registry/createResolvedContributionRegistry';
import { pluginReloadController } from '../../../../../../../cli/src/plugins/runtime/reload/singleton';
import { resolveExecutablePluginRuntimeRegistry } from '../../../../../../../cli/src/plugins/runtime/resolveExecutablePluginRuntimeRegistry';
import { serveAccountHomes } from '../../../../../../../ui/sources/dev/testkit/harness/actionHomesHttpHarness';
import { createRootLayoutFeaturesResponse } from '../../../../../../../ui/sources/dev/testkit/fixtures/featureFixtures';
import { createDefaultActionExecutor } from '../../../../../../../ui/sources/sync/ops/actions/defaultActionExecutor';
import { storage } from '../../../../../../../ui/sources/sync/domains/state/storage';
import { publishAppliedActiveServerSnapshot } from '../../../../../../../ui/sources/sync/runtime/orchestration/appliedActiveServerRuntime';
import { captureActiveServerAccountScopeLifetime, retireActiveServerAccountScopeLifetime } from '../../../../../../../ui/sources/sync/domains/scope/activeServerAccountScope';
import { installConnectedAccountDescriptorProjection, retireConnectedAccountDescriptorProjection } from '../../../../../../../ui/sources/sync/domains/connectedServices/connectedServiceRegistry';

const actionId = 'connectedServices.accounts.credentials.save';
const credentialPath = '/v4/connect/qualified/credential';
const materialsPath = '/v1/account/saved-secrets/resources/materials';
const currentnessPath = '/v1/account/encryption/currentness';
const service = { pluginId: 'example.credential-save', localId: 'fixture' };
const descriptor = PluginConnectedAccountDescriptorContributionV2Schema.parse({
    id: service.localId, title: 'Credential save fixture',
    authentication: { defaultModeId: 'manual', modes: [{
        id: 'manual', kind: 'manual', outcomeReconciliation: 'none',
        accountDirectSave: { fieldKeys: { token: 'apiKey' } },
        fields: [{ id: 'token', title: 'Token', secret: true, schema: { type: 'string', minLength: 24 } }],
    }, {
        id: 'short-token', kind: 'manual', outcomeReconciliation: 'none',
        accountDirectSave: { fieldKeys: { token: 'apiKey' } },
        fields: [{ id: 'token', title: 'Token', secret: true, schema: { type: 'string', maxLength: 8 } }],
    }] },
});

const homeId = 'srv_credential_save_fixture';
const cliProfileId = 'fixture-cli';
const features = createRootLayoutFeaturesResponse({ capabilities: { serverIdentity: { serverIdentityId: homeId } } });
const issueToken = (accountId: string) => auth.createToken(accountId, undefined, { kind: 'account', authority: 'present_user' });

function readPath(ref: { service: typeof service; accountId: string }) {
    const query = encodeQualifiedConnectedAccountV4StructuredQueryValue(QualifiedConnectedAccountRefSchema, ref);
    return `${credentialPath}?ref=${encodeURIComponent(query)}`;
}

function parseJson(body: string): unknown {
    try {
        return JSON.parse(body);
    } catch {
        throw new Error('Expected a JSON response from the credential journey');
    }
}

function parseCredential(body: string) {
    const parsed = QualifiedConnectedAccountCredentialSnapshotV4Schema.safeParse(parseJson(body));
    if (!parsed.success) throw new Error('Invalid qualified credential readback');
    return parsed.data;
}

async function readCredentialSecret(accountId: string, ref: string | undefined) {
    if (!ref) throw new Error('Expected a Saved Secret credential reference');
    const parsed = parseSavedSecretRefV1(ref);
    if (parsed.kind !== 'shared_resource') throw new Error('Expected a Saved Secret resource');
    const rows = await inTx(tx => listSavedSecretResourceMaterialsForAccountInTx(tx, accountId));
    const resource = rows.find(row => 'resourceId' in row && row.resourceId === parsed.resourceId);
    if (!resource || !('resourceId' in resource) || !resource.storedContent) {
        throw new Error('Expected Saved Secret material');
    }
    return { ...resource, storedContent: resource.storedContent };
}

describe('Account-direct credential save from composed clients', () => {
    let database: LightSqliteHarness;
    let registryLease: Awaited<ReturnType<typeof pluginReloadController.acquireRuntimeRegistry>>;

    beforeAll(async () => {
        database = await createLightSqliteHarness({ tempDirPrefix: 'happier-client-credential-save-', initAuth: true, initEncrypt: true });
        registryLease = await pluginReloadController.acquireRuntimeRegistry({
            resolveRuntimeRegistry: () => resolveExecutablePluginRuntimeRegistry({
                happyHomeDir: join(database.baseDir, 'cli-plugin-registry'),
                pluginIds: [],
                contributes: createResolvedContributionRegistry({ connectedAccountDescriptors: [{
                    definition: descriptor, pluginId: service.pluginId, provenance: 'external', source: { kind: 'path' },
                }] }),
            }),
        });
    }, 120_000);
    afterAll(async () => {
        try {
            await registryLease?.release();
            await pluginReloadController.shutdown();
        } finally {
            await database?.close();
        }
    });

    it('saves plaintext on the UI Home and refuses a declaration whose Account scope retired', async () => {
        const account = await db.account.create({ data: { encryptionMode: 'plain' } });
        const token = await issueToken(account.id);
        const ref = { service, accountId: 'ui-fixture' };
        const refusedRef = { service, accountId: 'retired-ui-fixture' };
        const value = randomBytes(24).toString('hex');
        await withAuthenticatedTestApp(app => {
            registerQualifiedConnectedAccountCredentialRoutesV4(app);
            registerSavedSecretResourceRoutes(app);
        }, async app => {
            const homes = await serveAccountHomes({
                homes: [{ key: 'intended', serverUrl: 'https://credential-save-ui.test', accountId: account.id,
                    serverIdentityId: homeId, credentials: { token } }],
                route: async request => {
                    if (request.path === '/v1/features') return Response.json(features);
                    if (request.path !== credentialPath && request.path !== materialsPath) return;
                    const response = await app.inject({
                        method: request.method, url: request.url.pathname + request.url.search,
                        headers: Object.fromEntries(request.headers),
                        ...(request.body === undefined ? {} : { payload: JSON.stringify(request.body) }),
                    });
                    return new Response(response.body, { status: response.statusCode });
                },
            });
            const home = homes.homes.intended!;
            publishAppliedActiveServerSnapshot({ serverId: home.id, serverUrl: home.serverUrl, generation: 0 });
            storage.setState({ profileScope: { serverId: home.id, accountId: account.id }, profile: AccountProfileSchema.parse({ id: account.id }) });
            const lifetime = captureActiveServerAccountScopeLifetime();
            try {
                if (!lifetime) throw new Error('Missing active UI Account scope');
                installConnectedAccountDescriptorProjection({
                    scopeKey: 'credential-save-fixture', status: 'ready', conflicts: [], errorReason: null,
                    descriptors: [ConnectedAccountUiProjectionEntryV1Schema.parse({
                        ...descriptor, serviceId: service.localId, pluginId: service.pluginId,
                        provenance: 'external', sourceKind: 'installed', capabilities: [],
                        availability: { state: 'available', reason: 'resolved' }, diagnostics: [],
                    })],
                }, lifetime);
                const executor = createDefaultActionExecutor();
                const save = (target: typeof ref) => executor.executeConfirmed(actionId, {
                    account: target, modeId: 'manual', fields: { token: value },
                }, { surface: 'ui', serverId: home.id });
                const from = homes.httpRequests.length;
                const result = await save(ref);
                const traffic = homes.httpRequests.slice(from);
                const writeIndex = traffic.findIndex(request => request.method === 'POST' && request.path === credentialPath
                    && request.home === 'intended' && request.accountId === account.id);
                expect(writeIndex >= 0 && traffic.slice(0, writeIndex).some(request => request.method === 'GET' &&
                    request.path === currentnessPath && request.home === 'intended' && request.accountId === account.id)).toBe(true);
                const stored = await app.inject({ method: 'GET', url: readPath(ref), headers: { authorization: `Bearer ${token}` } });
                expect(stored.statusCode).toBe(200);
                const row = parseCredential(stored.body);
                expect(result.ok).toBe(true);
                const receipt = CONNECTED_SERVICE_CONFIGURATION_ACTION_OUTPUT_SCHEMAS_V1[actionId]
                    .safeParse(result.ok ? result.result : null);
                if (!receipt.success) throw new Error('Invalid UI credential save receipt');
                expect(sameQualifiedConnectedAccountRef(receipt.data.account, ref)).toBe(true);
                expect(receipt.data.credentialRevision === row.credentialRevision).toBe(true);
                expect(row.content.t === 'plain').toBe(true);
                if (row.content.t !== 'plain') throw new Error('Expected plaintext Account envelope');
                const payload = parseQualifiedConnectedAccountCredentialPlaintextV1({
                    ref, authenticationModeId: 'manual', plaintext: row.content.v,
                });
                expect(Object.keys(payload.values).length).toBe(0);
                const resource = await readCredentialSecret(account.id, payload.secretRefs?.apiKey);
                expect(resource.storedContent.t === 'plain' && resource.storedContent.v.value === value).toBe(true);

                const selectedRef = { service, accountId: 'ui-selected-fixture' };
                const mismatchRef = { service, accountId: 'ui-schema-mismatch-fixture' };
                const saveSelection = (target: typeof ref, modeId: string) => executor.executeConfirmed(actionId, {
                    account: target, modeId, fields: {},
                    selectedSecrets: { token: { ref: resource.entry.ref, resourceRevision: resource.entry.revision } },
                }, { surface: 'ui', serverId: home.id });

                const selectionStart = homes.httpRequests.length;
                const selected = await saveSelection(selectedRef, 'manual');
                expect(selected.ok ? null : selected.errorCode).toBe(null);
                const selectionTraffic = homes.httpRequests.slice(selectionStart);
                const readIndex = selectionTraffic.findIndex(request => request.method === 'GET' && request.path === materialsPath);
                const selectionWriteIndex = selectionTraffic.findIndex(request => request.method === 'POST' && request.path === credentialPath);
                expect(selectionTraffic.filter(request => request.method === 'GET' && request.path === materialsPath).length).toBe(1);
                expect(readIndex >= 0 && selectionWriteIndex > readIndex).toBe(true);
                const selectedRow = await app.inject({ method: 'GET', url: readPath(selectedRef), headers: { authorization: `Bearer ${token}` } });
                expect(selectedRow.statusCode).toBe(200);
                const selectedContent = parseCredential(selectedRow.body).content;
                if (selectedContent.t !== 'plain') throw new Error('Expected plaintext Account envelope');
                const selectionPayload = parseQualifiedConnectedAccountCredentialPlaintextV1({
                    ref: selectedRef, authenticationModeId: 'manual', plaintext: selectedContent.v,
                });
                expect(selectionPayload.secretRefs?.apiKey === resource.entry.ref && Object.keys(selectionPayload.values).length === 0).toBe(true);

                const mismatchStart = homes.httpRequests.length;
                const mismatch = await saveSelection(mismatchRef, 'short-token');
                expect(mismatch.ok ? null : mismatch.errorCode).toBe('connected_account_manual_fields_invalid');
                expect(homes.httpRequests.slice(mismatchStart).some(request => request.method === 'POST' && request.path === credentialPath)).toBe(false);
                const missingMismatch = await app.inject({ method: 'GET', url: readPath(mismatchRef), headers: { authorization: `Bearer ${token}` } });
                expect(missingMismatch.statusCode).toBe(404);
                expect((await readCredentialSecret(account.id, resource.entry.ref)).entry.revision).toBe(resource.entry.revision);

                retireActiveServerAccountScopeLifetime();
                const afterRetirement = homes.httpRequests.length;
                const refused = await save(refusedRef);
                expect(refused.ok ? null : refused.errorCode).toBe('connected_account_configuration_target_unavailable');
                expect(homes.httpRequests.slice(afterRetirement).some(request => request.method === 'POST' && request.path === credentialPath)).toBe(false);
                const missing = await app.inject({ method: 'GET', url: readPath(refusedRef), headers: { authorization: `Bearer ${token}` } });
                expect(missing.statusCode).toBe(404);
            } finally {
                if (lifetime) retireConnectedAccountDescriptorProjection(lifetime);
                await homes.dispose();
            }
        }, { authentication: 'real' });
    }, 120_000);

    it.each(['paired-terminal', 'signed-root daemon'] as const)('saves E2EE through the %s CLI Action and opens the exact Home writer revision', async ingress => {
        const signedRoot = ingress === 'signed-root daemon';
        const secret = randomBytes(32);
        const material = { type: 'legacy' as const, secret };
        const contentPrivateKey = deriveAccountMachineKeyFromRecoverySecret(secret);
        const contentPublicKey = tweetnacl.box.keyPair.fromSecretKey(contentPrivateKey).publicKey;
        const account = await db.account.create({ data: {
            ...createSignedAccountContentBinding(contentPublicKey), encryptionMode: 'e2ee', settingsVersion: 1, terminalPresentUserPolicy: 'allowed',
            settings: sealAccountScopedBlobCiphertext({
                kind: 'account_settings', material, randomBytes,
                payload: { actionsSettingsV1: { v: 1, actions: {}, approvalWaivedSurfaces: { [actionId]: ['cli'] } } },
            }),
        } });
        const token = signedRoot ? await issueToken(account.id)
            : await auth.createToken(account.id, undefined, { kind: 'terminal', authority: 'account_automation' });
        const credentials = { token, encryption: material };
        const ref = { service, accountId: 'cli-fixture' };
        const value = randomBytes(24).toString('hex');
        const homeDir = join(database.baseDir, signedRoot ? 'cli-daemon-home' : 'cli-terminal-home');
        const authenticatedRequests: string[] = [];
        const rootIngress = `POST ${SIGNED_ROOT_ACTION_EXECUTE_PATH}`;
        vi.stubEnv('HAPPIER_HOME_DIR', homeDir);
        vi.stubEnv('HAPPIER_CLI_PRESENT_USER', 'allowed');
        if (signedRoot) vi.stubEnv('HAPPIER_DAEMON_LIFECYCLE_SCOPE_ID', cliProfileId);
        reloadConfiguration();
        try {
            await withAuthenticatedTestApp(app => {
                app.addHook('onRequest', async (request: { headers: { authorization?: string }; method: string; url: string }) => {
                    if (request.headers.authorization === `Bearer ${token}`) {
                        authenticatedRequests.push(`${request.method} ${request.url}`);
                    }
                });
                registerAccountEncryptionRoutes(app);
                registerAccountSettingsRoutes(app);
                registerSavedSecretResourceRoutes(app);
                registerQualifiedConnectedAccountCredentialRoutesV4(app);
                app.get('/v1/features', async () => features);
            }, async app => {
                const endpoint = await app.listen({ host: '127.0.0.1', port: 0 });
                const profile = await seedTestServerProfile({ id: cliProfileId, homeId,
                    serverUrl: 'https://credential-save-cli.test', localServerUrl: endpoint });
                await writeStoredCredentialsForServerId(profile.id, credentials);
                let daemon: ReturnType<typeof createDaemonControlApp> | undefined;
                try {
                    if (signedRoot) {
                        const machineId = 'credential-save-fixture-machine';
                        const controlToken = randomBytes(24).toString('hex');
                        const executor = createCliActionExecutorFromCredentials({
                            credentials, serverId: profile.id, serverIdentityId: homeId, serverApiUrl: endpoint,
                            readCredentials: () => readStoredCredentialsForServerId(profile.id),
                        });
                        daemon = createDaemonControlApp({
                            getChildren: () => [], machineId, controlToken,
                            stopSession: async () => ({ status: 'not_found' }),
                            spawnSession: async () => { throw new Error('Credential save must not spawn a session'); },
                            requestShutdown: () => {},
                            onHappySessionWebhook: () => {},
                            externalActionApi: {
                                currentServerId: profile.id, currentAccountId: account.id,
                                terminalPolicyScope: { token, serverHttpBaseUrl: endpoint },
                                verifyPat: async () => { throw new Error('Expected the private signed-root route'); },
                                executor,
                                resolveTarget: createDaemonExternalActionTargetResolver({ credentials, serverApiUrl: endpoint }),
                            },
                        });
                        // Observe the HTTP boundary without retaining credentials or request bodies.
                        daemon.addHook('preHandler', async request => {
                            if (request.method === 'POST' && request.url === SIGNED_ROOT_ACTION_EXECUTE_PATH
                                && request.headers['x-happier-daemon-token'] === controlToken) {
                                authenticatedRequests.push(rootIngress);
                            }
                        });
                        const controlUrl = await daemon.listen({ host: '127.0.0.1', port: 0 });
                        writeDaemonState({ pid: process.pid, httpPort: Number(new URL(controlUrl).port), controlToken,
                            startedAt: Date.now(), startedWithCliVersion: 'test', machineId, accountId: account.id });
                    }
                    const save = async (input: unknown) => {
                        let output = '';
                        const previousExit = process.exitCode;
                        process.exitCode = undefined;
                        const stdout = vi.spyOn(process.stdout, 'write').mockImplementation((chunk, ...args) => {
                            output += String(chunk);
                            const callback = args.find(argument => typeof argument === 'function');
                            callback?.();
                            return true;
                        });
                        try {
                            await handleActionsCommand(['invoke', actionId, '--server-id', profile.id, '--input-json',
                                JSON.stringify(input), '--json']);
                            return { output, exitCode: process.exitCode };
                        } finally {
                            stdout.mockRestore();
                            process.exitCode = previousExit;
                        }
                    };
                    const { output, exitCode } = await save({ account: ref, modeId: 'manual', fields: { token: value } });
                    expect(exitCode).toBe(0);
                    const rootIndex = authenticatedRequests.indexOf(rootIngress);
                    const writeIndex = authenticatedRequests.indexOf(`POST ${credentialPath}`);
                    if (signedRoot) expect(rootIndex).toBeGreaterThanOrEqual(0);
                    expect(writeIndex > rootIndex
                        && authenticatedRequests.slice(rootIndex + 1, writeIndex).includes(`GET ${currentnessPath}`)).toBe(true);
                    const readSave = async (output: string, entered: string) => {
                        const stored = await fetch(endpoint + readPath(ref), { headers: { authorization: `Bearer ${token}` } });
                        expect(stored.status).toBe(200);
                        const row = parseCredential(await stored.text());
                        expect(output.includes(entered) || output.includes(value) || output.includes(token)).toBe(false);
                        expect(isDeepStrictEqual(parseJson(output), { v: 1, ok: true, kind: 'actions_invoke',
                            data: { applied: true, account: ref, credentialRevision: row.credentialRevision } })).toBe(true);
                        expect(row.content.t === 'encrypted').toBe(true);
                        const plaintext = openQualifiedConnectedAccountContentEnvelope({ kind: 'credential', accountMode: 'e2ee',
                            envelope: row.content, material });
                        const payload = parseQualifiedConnectedAccountCredentialPlaintextV1({ ref, authenticationModeId: 'manual', plaintext });
                        expect(Object.keys(payload.values).length).toBe(0);
                        const resource = await readCredentialSecret(account.id, payload.secretRefs?.apiKey);
                        if (resource.storedContent.t !== 'encrypted' || !resource.encryptedDataKey || resource.entry.revision === null) {
                            throw new Error('Expected sealed Saved Secret material and owner envelope');
                        }
                        const dataKey = openEncryptedDataKeyEnvelopeV1({
                            envelope: new Uint8Array(resource.encryptedDataKey), recipientSecretKeyOrSeed: contentPrivateKey,
                        });
                        if (!dataKey) throw new Error('Could not open Saved Secret owner envelope');
                        try {
                            const content = openSavedSecretResourceStoredContentV1({
                                resourceId: resource.resourceId, mode: 'e2ee', storedContent: resource.storedContent,
                                resourceDataKey: dataKey,
                            });
                            expect(content?.value === entered).toBe(true);
                        } finally {
                            dataKey.fill(0);
                        }
                        return { credentialRevision: row.credentialRevision, resource, resourceRevision: resource.entry.revision };
                    };
                    const created = await readSave(output, value);
                    const { resource } = created;
                    const selectedRef = { service, accountId: 'cli-selected-fixture' };
                    const mismatchRef = { service, accountId: 'cli-schema-mismatch-fixture' };
                    const saveSelection = (target: typeof ref, modeId: string) => save({
                        account: target, modeId, fields: {},
                        selectedSecrets: { token: { ref: resource.entry.ref, resourceRevision: resource.entry.revision } },
                    });
                    const selectionStart = authenticatedRequests.length;
                    const selection = await saveSelection(selectedRef, 'manual');
                    expect(selection.exitCode).toBe(0);
                    const selectionTraffic = authenticatedRequests.slice(selectionStart);
                    const readIndex = selectionTraffic.indexOf(`GET ${materialsPath}`);
                    const selectionWriteIndex = selectionTraffic.indexOf(`POST ${credentialPath}`);
                    expect(selectionTraffic.filter(request => request === `GET ${materialsPath}`).length).toBe(1);
                    expect(readIndex >= 0 && selectionWriteIndex > readIndex).toBe(true);
                    if (signedRoot) {
                        const ingressIndex = selectionTraffic.indexOf(rootIngress);
                        expect(ingressIndex >= 0 && readIndex > ingressIndex).toBe(true);
                    }
                    const selectedRow = await app.inject({ method: 'GET', url: readPath(selectedRef), headers: { authorization: `Bearer ${token}` } });
                    expect(selectedRow.statusCode).toBe(200);
                    const selectedSnapshot = parseCredential(selectedRow.body);
                    const selectedPlaintext = openQualifiedConnectedAccountContentEnvelope({ kind: 'credential', accountMode: 'e2ee',
                        envelope: selectedSnapshot.content, material });
                    const selectedPayload = parseQualifiedConnectedAccountCredentialPlaintextV1({
                        ref: selectedRef, authenticationModeId: 'manual', plaintext: selectedPlaintext,
                    });
                    expect(selectedPayload.secretRefs?.apiKey === resource.entry.ref && Object.keys(selectedPayload.values).length === 0).toBe(true);
                    expect(selection.output.includes(value) || selection.output.includes(token)).toBe(false);
                    expect(isDeepStrictEqual(parseJson(selection.output), { v: 1, ok: true, kind: 'actions_invoke',
                        data: { applied: true, account: selectedRef, credentialRevision: selectedSnapshot.credentialRevision } })).toBe(true);

                    const mismatchStart = authenticatedRequests.length;
                    const mismatch = await saveSelection(mismatchRef, 'short-token');
                    expect(mismatch.exitCode).toBe(1);
                    expect(mismatch.output.includes(value) || mismatch.output.includes(token)).toBe(false);
                    expect(mismatch.output.includes('connected_account_manual_fields_invalid')).toBe(true);
                    expect(authenticatedRequests.slice(mismatchStart).includes(`POST ${credentialPath}`)).toBe(false);
                    const missingMismatch = await app.inject({ method: 'GET', url: readPath(mismatchRef), headers: { authorization: `Bearer ${token}` } });
                    expect(missingMismatch.statusCode).toBe(404);
                    expect((await readCredentialSecret(account.id, resource.entry.ref)).entry.revision).toBe(resource.entry.revision);

                    if (!signedRoot) {
                        const replacement = randomBytes(24).toString('hex');
                        const rotationStart = authenticatedRequests.length;
                        const rotation = await save({
                            account: ref, modeId: 'manual', fields: { token: replacement },
                            expectedCredentialRevision: created.credentialRevision,
                        });
                        expect(rotation.exitCode).toBe(0);
                        const rotationTraffic = authenticatedRequests.slice(rotationStart);
                        const writeIndex = rotationTraffic.indexOf(`POST ${credentialPath}`);
                        const readsBeforeWrite = rotationTraffic.slice(0, writeIndex);
                        expect(writeIndex >= 0 && readsBeforeWrite.includes(`GET ${currentnessPath}`)
                            && readsBeforeWrite.includes(`GET ${materialsPath}`)).toBe(true);
                        const rotated = await readSave(rotation.output, replacement);
                        expect(rotated.credentialRevision !== created.credentialRevision).toBe(true);
                        expect(rotated.resource.resourceId === resource.resourceId).toBe(true);
                        expect(rotated.resourceRevision).toBe(created.resourceRevision + 1);
                    }
                } finally {
                    if (daemon) {
                        try {
                            await daemon.close();
                        } finally {
                            await clearDaemonStateForTestTeardown({ includeLockFile: false });
                        }
                    }
                }
            }, { authentication: 'real' });
        } finally {
            contentPrivateKey.fill(0);
            vi.unstubAllEnvs();
            reloadConfiguration();
        }
    }, 120_000);
});
