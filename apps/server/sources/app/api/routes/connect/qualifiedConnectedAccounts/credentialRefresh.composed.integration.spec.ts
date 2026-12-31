import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import type { ConnectedAccountRuntime } from '@happier-dev/plugin-sdk/connected-accounts';
import { AccountSettingsSchema } from '@happier-dev/protocol';
import { formatSharedSavedSecretRefV1 } from '@happier-dev/protocol/account/settings/savedSecretReferenceV1';
import { parseQualifiedConnectedAccountCredentialPlaintextV1, projectQualifiedConnectedAccountCredentialPlaintextV1 } from '@happier-dev/protocol/connect/legacyConnectedServiceCompatibility';
import { PluginConnectedAccountDescriptorContributionV2Schema } from '@happier-dev/protocol/connect/plugin-connected-account-authentication-v2';
import { auth } from '@/app/auth/auth';
import { listSavedSecretResourceMaterialsForAccountInTx } from '@/app/account/savedSecrets/savedSecretResourceService';
import { db } from '@/storage/db';
import { inTx } from '@/storage/inTx';
import { createLightSqliteHarness } from '@/testkit/lightSqliteHarness';
import { withAuthenticatedTestApp } from '../../../testkit/sqliteFastify';
import { registerSavedSecretResourceRoutes } from '../../account/registerSavedSecretResourceRoutes';
import { resolveQualifiedConnectedAccountStoredMetadata } from './credentialStoredMetadataAdapter';
import { registerQualifiedConnectedAccountCredentialRoutesV4 } from './registerQualifiedConnectedAccountCredentialRoutesV4';
import { mutateQualifiedConnectedAccountCredentialV4, QualifiedConnectedAccountCredentialConflictError, readQualifiedConnectedAccountCredentialV4 } from '../../../../../../../cli/src/api/client/qualifiedConnectedAccountApi';
import { runWithServerHttpBaseUrl } from '../../../../../../../cli/src/api/client/serverHttpBaseUrl';
import { configuration, reloadConfiguration } from '../../../../../../../cli/src/configuration';
import { createActiveAccountSettingsConnectedAccountSecrets } from '../../../../../../../cli/src/daemon/connectedServices/qualifiedConnectedAccountDaemonPersistence';
import { createQualifiedConnectedAccountEstablishedRuntimeOwner } from '../../../../../../../cli/src/daemon/connectedServices/qualifiedConnectedAccountEstablishedRuntimeOwner';
import { refreshQualifiedConnectedAccount } from '../../../../../../../cli/src/daemon/connectedServices/refresh/refreshQualifiedConnectedAccount';
import { writeStoredCredentialsForServerId } from '../../../../../../../cli/src/persistence';
import { createConnectedAccountContributionRegistry } from '../../../../../../../cli/src/plugins/runtime/connectedAccounts/contributionRegistry';
import { createConnectedAccountHostRuntimeInvoker } from '../../../../../../../cli/src/plugins/runtime/connectedAccounts/runtimeInvoker';
import { createLoggerAndEventsAvailablePluginInvocationServiceBinding } from '../../../../../../../cli/src/plugins/runtime/invocation/services/factory';
import type { PluginReloadController } from '../../../../../../../cli/src/plugins/runtime/reload/controller';
import { createPluginRuntimeOccurrenceId } from '../../../../../../../cli/src/plugins/runtime/runtimeSlots';
import { resolveAccountSettingsScopeKey } from '../../../../../../../cli/src/settings/accountSettings/accountSettingsScopeKey';
import { resetActiveAccountSettingsSnapshotForTests, setActiveAccountSettingsSnapshot } from '../../../../../../../cli/src/settings/accountSettings/activeAccountSettingsSnapshot';

it('refreshes an Account-direct credential under its lease while retaining Saved Secret custody', async () => {
    const database = await createLightSqliteHarness({ tempDirPrefix: 'happier-credential-refresh-', initAuth: true, initEncrypt: true });
    try {
        vi.stubEnv('HAPPIER_HOME_DIR', join(database.baseDir, 'cli-home'));
        reloadConfiguration();
        const account = await db.account.create({ data: { encryptionMode: 'plain' } });
        const seedToken = await auth.createToken(account.id, undefined, { kind: 'account', authority: 'present_user' });
        const token = await auth.createToken(account.id, undefined, { kind: 'terminal', authority: 'account_automation' });
        const credentials = { token, encryption: null };
        await writeStoredCredentialsForServerId(configuration.activeServerId, credentials);
        const scopeKey = resolveAccountSettingsScopeKey(credentials);
        setActiveAccountSettingsSnapshot({
            source: 'network', settings: AccountSettingsSchema.parse({}), rawSettings: {},
            settingsVersion: 0, loadedAtMs: Date.now(), settingsSecretsReadKeys: [], scopeKey,
        });
        const service = { pluginId: 'example.credential-refresh', localId: 'fixture' };
        const ref = { service, accountId: 'refresh-fixture' };
        const descriptor = PluginConnectedAccountDescriptorContributionV2Schema.parse({
            id: service.localId, title: 'Credential refresh fixture',
            authentication: { defaultModeId: 'manual', modes: [{
                id: 'manual', kind: 'manual', outcomeReconciliation: 'none',
                accountDirectSave: { fieldKeys: { token: 'apiKey', cursor: 'cursor' } },
                fields: [
                    { id: 'token', title: 'Token', secret: true, schema: { type: 'string' } },
                    { id: 'cursor', title: 'Cursor', schema: { type: 'string' } },
                ],
            }] },
        });
        const resourceId = 'credential-refresh-fixture';
        const reference = formatSharedSavedSecretRefV1(resourceId);
        const heldValue = randomBytes(24).toString('hex');
        const initialCursor = randomBytes(24).toString('hex');
        let nextCursor = randomBytes(24).toString('hex');
        let expireLease = false;
        let readsHeldValue = false;
        const runtime: ConnectedAccountRuntime = {
            authentication: { modes: {} },
            async refresh({ credentials, stagedCredentials }) {
                readsHeldValue = await credentials.get('apiKey') === heldValue;
                await stagedCredentials.set('cursor', nextCursor);
                if (expireLease) {
                    await db.serviceAccountToken.updateMany({
                        where: { accountId: account.id, connectedAccountId: ref.accountId },
                        data: { refreshLeaseExpiresAt: new Date(0) },
                    });
                }
                return { status: 'connected' };
            },
            async revoke() { return { status: 'remoteUnsupported' }; },
            async status() { return { status: 'connected' }; },
            async materialize() { return { kind: 'environment', env: {} }; },
        };
        const occurrenceId = createPluginRuntimeOccurrenceId(service.pluginId);
        const contributions = createConnectedAccountContributionRegistry({
            descriptors: [{ definition: descriptor, pluginId: service.pluginId, provenance: 'external', source: { kind: 'path' } }],
            activateOnDemand: async () => {},
            readRegistrations: () => [{ pluginId: service.pluginId, localId: service.localId, occurrenceId, runtime }],
            readPluginOccurrenceId: () => occurrenceId,
            readPluginSourceCustody: () => ({ kind: 'managed', immutableGenerationId: 'fixture-generation', installSource: 'archive' }),
            isPluginOccurrenceCurrent: () => true,
        });
        const resolveRuntime = (target: typeof service) => contributions.resolve(target);
        const invoker = createConnectedAccountHostRuntimeInvoker({
            resolveRuntime,
            resolvePlugin: () => ({ version: '1.0.0', hostAccessRequests: [] }),
            resolveHostPolicy: () => ({ hostAccess: [], serviceBinding:
                createLoggerAndEventsAvailablePluginInvocationServiceBinding('fixture', 'producer', []) }),
            // This synthetic provider invokes no platform services.
            createServices: () => ({}) as Parameters<ConnectedAccountRuntime['status']>[0]['services'],
            registerRawForRedaction() {},
        });
        const registry = { connectedAccountContributions: contributions, resolveConnectedAccountRuntime: resolveRuntime,
            connectedAccountRuntimeInvoker: invoker };
        const readResource = async () => {
            const rows = await inTx(tx => listSavedSecretResourceMaterialsForAccountInTx(tx, account.id));
            const row = rows.find(candidate => 'resourceId' in candidate && candidate.resourceId === resourceId);
            if (!row || !('resourceId' in row) || row.storedContent?.t !== 'plain') throw new Error('Expected fixture Saved Secret');
            return { revision: row.revision, value: row.storedContent.v.value };
        };
        const owner = createQualifiedConnectedAccountEstablishedRuntimeOwner({
            credentials,
            // Supply the loaded synthetic plugin and exercise the real catalog transport below.
            reloadController: { acquireRuntimeRegistry: async () => ({ registry, source: 'active', release: async () => {} }),
                isRuntimeRegistryCurrent: () => true } as unknown as Pick<PluginReloadController, 'acquireRuntimeRegistry' | 'isRuntimeRegistryCurrent'>,
            getAccountEncryptionMode: async () => 'plain',
            configuration: { read: async () => null, secrets: createActiveAccountSettingsConnectedAccountSecrets({ expectedScopeKey: scopeKey }) },
        });
        try {
            await withAuthenticatedTestApp(app => {
                registerSavedSecretResourceRoutes(app);
                registerQualifiedConnectedAccountCredentialRoutesV4(app);
                app.get('/v1/features', async () => ({ features: {}, capabilities: {} }));
            }, async app => {
                const endpoint = await app.listen({ host: '127.0.0.1', port: 0 });
                await runWithServerHttpBaseUrl(endpoint, async () => {
                    const metadata = { scopes: [] };
                    await mutateQualifiedConnectedAccountCredentialV4({ token: seedToken, mutation: {
                        ref, authenticationModeId: 'manual', metadata, expectedCredentialRevision: null,
                        content: { t: 'plain', v: projectQualifiedConnectedAccountCredentialPlaintextV1({
                            ref, authenticationModeId: 'manual', metadata, now: Date.now(),
                            payload: { v: 1, values: { cursor: initialCursor }, secretRefs: { apiKey: reference } },
                        }) },
                        savedSecretResourceIds: [resourceId],
                        savedSecretCustody: { creates: [{
                            resourceId, displayName: 'Token', kind: 'apiKey', encryptionMode: 'plain',
                            storedContent: { t: 'plain', v: { v: 1, name: 'Token', kind: 'apiKey', value: heldValue } },
                        }] },
                    } });
                    const read = async () => {
                        const row = await readQualifiedConnectedAccountCredentialV4({ token, ref });
                        if (!row || row.content.t !== 'plain') throw new Error('Expected fixture credential');
                        const stored = await db.serviceAccountToken.findFirstOrThrow({
                            where: { accountId: account.id, connectedAccountId: ref.accountId },
                            select: { id: true, metadata: true },
                        });
                        const heldIds = resolveQualifiedConnectedAccountStoredMetadata({ rowId: stored.id, metadata: stored.metadata }).savedSecretResourceIds;
                        expect(heldIds?.length === 1 && heldIds[0] === resourceId).toBe(true);
                        return { row, payload: parseQualifiedConnectedAccountCredentialPlaintextV1({
                            ref, authenticationModeId: 'manual', plaintext: row.content.v,
                        }) };
                    };
                    const before = await read();
                    const heldBefore = await readResource();
                    const refresh = (expectedCredential: typeof before.row, operationId: string) =>
                        refreshQualifiedConnectedAccount({ account: ref, token, ownerId: 'fixture-machine', leaseMs: 60_000,
                            operationId, expectedCredential, resolveV4Support: () => 'advertised', establishedRuntimeOwner: owner })
                            .then(result => result.status, error => error instanceof QualifiedConnectedAccountCredentialConflictError ? error.code : 'unexpected_failure');

                    expect(await refresh(before.row, 'refresh-inline')).toBe('refreshed');
                    expect(readsHeldValue).toBe(true);
                    const after = await read();
                    expect(after.row.credentialRevision === before.row.credentialRevision).toBe(false);
                    expect(after.payload.secretRefs?.apiKey === reference && !Object.hasOwn(after.payload.values, 'apiKey')
                        && after.payload.values.cursor === nextCursor).toBe(true);
                    const heldAfter = await readResource();
                    expect(heldAfter.revision === heldBefore.revision && heldAfter.value === heldValue).toBe(true);

                    expireLease = true;
                    nextCursor = randomBytes(24).toString('hex');
                    expect(await refresh(after.row, 'refresh-expired')).toBe('connect_credential_mutation_superseded');
                    const refused = await read();
                    expect(refused.row.credentialRevision === after.row.credentialRevision
                        && refused.payload.values.cursor === after.payload.values.cursor
                        && refused.payload.secretRefs?.apiKey === reference).toBe(true);
                    const heldAfterRefusal = await readResource();
                    expect(heldAfterRefusal.revision === heldBefore.revision && heldAfterRefusal.value === heldValue).toBe(true);
                }).catch(error => {
                    // Axios errors may retain authenticated request bodies and headers.
                    if (error instanceof Error && error.name === 'AssertionError') throw error;
                    throw new Error('Credential refresh fixture request failed');
                });
            }, { authentication: 'real' });
        } finally {
            contributions.dispose();
        }
    } finally {
        try {
            await database.close();
        } finally {
            resetActiveAccountSettingsSnapshotForTests();
            vi.unstubAllEnvs();
            reloadConfiguration();
        }
    }
}, 120_000);
