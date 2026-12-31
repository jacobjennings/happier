import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import tweetnacl from 'tweetnacl';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
    QualifiedConnectedAccountCredentialSnapshotV4Schema,
    QualifiedConnectedAccountRefSchema,
    encodeQualifiedConnectedAccountV4StructuredQueryValue,
} from '@happier-dev/protocol';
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
import { registerAccountSettingsRoutes } from '../../account/registerAccountSettingsRoutes';
import { registerSavedSecretResourceRoutes } from '../../account/registerSavedSecretResourceRoutes';
import { registerQualifiedConnectedAccountCredentialRoutesV4 } from './registerQualifiedConnectedAccountCredentialRoutesV4';
import { handleActionsCommand } from '../../../../../../../cli/src/cli/commands/actions';
import { reloadConfiguration } from '../../../../../../../cli/src/configuration';
import { writeStoredCredentialsForServerId } from '../../../../../../../cli/src/persistence';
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
const currentnessPath = '/v1/account/encryption/currentness';
const secretMaterialsPath = '/v1/account/saved-secrets/resources/materials';
const service = { pluginId: 'example.credential-save', localId: 'fixture' };
const descriptor = PluginConnectedAccountDescriptorContributionV2Schema.parse({
    id: service.localId, title: 'Credential save fixture',
    authentication: { defaultModeId: 'manual', modes: [{
        id: 'manual', kind: 'manual', outcomeReconciliation: 'none',
        accountDirectSave: { fieldKeys: { token: 'apiKey' } },
        fields: [{ id: 'token', title: 'Token', secret: true, schema: { type: 'string', minLength: 1 } }],
    }] },
});

const homeId = 'srv_credential_save_fixture';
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

    beforeAll(async () => {
        database = await createLightSqliteHarness({ tempDirPrefix: 'happier-client-credential-save-', initAuth: true, initEncrypt: true });
    }, 120_000);
    afterAll(async () => { await database?.close(); });

    it('saves plaintext on the UI Home and refuses a declaration whose Account scope retired', async () => {
        const account = await db.account.create({ data: { encryptionMode: 'plain' } });
        const token = await issueToken(account.id);
        const ref = { service, accountId: 'ui-fixture' };
        const refusedRef = { service, accountId: 'retired-ui-fixture' };
        const value = randomBytes(24).toString('hex');
        await withAuthenticatedTestApp(registerQualifiedConnectedAccountCredentialRoutesV4, async app => {
            const homes = await serveAccountHomes({
                homes: [{ key: 'intended', serverUrl: 'https://credential-save-ui.test', accountId: account.id,
                    serverIdentityId: homeId, credentials: { token } }],
                route: async request => {
                    if (request.path === '/v1/features') return Response.json(features);
                    if (request.path !== credentialPath) return;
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
                expect(result.ok && isDeepStrictEqual(result.result, {
                    applied: true, account: ref, credentialRevision: row.credentialRevision,
                })).toBe(true);
                expect(row.content.t === 'plain').toBe(true);
                if (row.content.t !== 'plain') throw new Error('Expected plaintext Account envelope');
                const payload = parseQualifiedConnectedAccountCredentialPlaintextV1({
                    ref, authenticationModeId: 'manual', plaintext: row.content.v,
                });
                expect(Object.keys(payload.values).length).toBe(0);
                const resource = await readCredentialSecret(account.id, payload.secretRefs?.apiKey);
                expect(resource.storedContent.t === 'plain' && resource.storedContent.v.value === value).toBe(true);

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

    it('creates and rotates E2EE through the paired-terminal CLI Action on the exact Home', async () => {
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
        // Account-kind CLI credentials enter the daemon's signed-root path.
        // A paired terminal without a daemon invokes the Account Action locally.
        const token = await auth.createToken(account.id, undefined, { kind: 'terminal', authority: 'account_automation' });
        const credentials = { token, encryption: material };
        const ref = { service, accountId: 'cli-fixture' };
        const value = randomBytes(24).toString('hex');
        const replacement = randomBytes(24).toString('hex');
        const homeDir = join(database.baseDir, 'cli-home');
        const authenticatedRequests: string[] = [];
        vi.stubEnv('HAPPIER_HOME_DIR', homeDir);
        vi.stubEnv('HAPPIER_CLI_PRESENT_USER', 'allowed');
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
                const profile = await seedTestServerProfile({ id: 'fixture-cli', homeId,
                    serverUrl: 'https://credential-save-cli.test', localServerUrl: endpoint });
                await writeStoredCredentialsForServerId(profile.id, credentials);
                const lease = await pluginReloadController.acquireRuntimeRegistry({
                    resolveRuntimeRegistry: () => resolveExecutablePluginRuntimeRegistry({ happyHomeDir: homeDir,
                        pluginIds: [], contributes: createResolvedContributionRegistry({ connectedAccountDescriptors: [{
                            definition: descriptor, pluginId: service.pluginId, provenance: 'external', source: { kind: 'path' },
                        }] }) }),
                });
                try {
                    const saveAndRead = async (entered: string, expectedCredentialRevision?: string) => {
                        let output = '';
                        const previousExit = process.exitCode;
                        process.exitCode = undefined;
                        const stdout = vi.spyOn(process.stdout, 'write').mockImplementation((chunk, ...args) => {
                            output += String(chunk);
                            const callback = args.find(argument => typeof argument === 'function');
                            callback?.();
                            return true;
                        });
                        const requestStart = authenticatedRequests.length;
                        try {
                            await handleActionsCommand(['invoke', actionId, '--server-id', profile.id, '--input-json',
                                JSON.stringify({ account: ref, modeId: 'manual', fields: { token: entered },
                                    ...(expectedCredentialRevision === undefined ? {} : { expectedCredentialRevision }),
                                }), '--json']);
                            expect(process.exitCode).toBe(0);
                        } finally {
                            stdout.mockRestore();
                            process.exitCode = previousExit;
                        }
                        const requests = authenticatedRequests.slice(requestStart);
                        const writeIndex = requests.indexOf(`POST ${credentialPath}`);
                        const readsBeforeWrite = requests.slice(0, writeIndex);
                        expect(writeIndex >= 0 && readsBeforeWrite.includes(`GET ${currentnessPath}`)).toBe(true);
                        if (expectedCredentialRevision !== undefined) {
                            expect(readsBeforeWrite.includes(`GET ${secretMaterialsPath}`)).toBe(true);
                        }
                        const stored = await app.inject({ method: 'GET', url: readPath(ref), headers: { authorization: `Bearer ${token}` } });
                        expect(stored.statusCode).toBe(200);
                        const row = parseCredential(stored.body);
                        expect([value, replacement, token].some(protectedValue => output.includes(protectedValue))).toBe(false);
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
                        return { credentialRevision: row.credentialRevision, resourceId: resource.resourceId, resourceRevision: resource.entry.revision };
                    };

                    const created = await saveAndRead(value);
                    const rotated = await saveAndRead(replacement, created.credentialRevision);
                    expect(rotated.credentialRevision !== created.credentialRevision).toBe(true);
                    expect(rotated.resourceId === created.resourceId).toBe(true);
                    expect(rotated.resourceRevision).toBe(created.resourceRevision + 1);
                } finally {
                    await lease.release();
                    await pluginReloadController.shutdown();
                }
            }, { authentication: 'real' });
        } finally {
            contentPrivateKey.fill(0);
            vi.unstubAllEnvs();
            reloadConfiguration();
        }
    }, 120_000);
});
