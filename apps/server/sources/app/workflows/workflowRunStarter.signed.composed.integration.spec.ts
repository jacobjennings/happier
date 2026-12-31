import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { mkdir, realpath } from 'node:fs/promises';
import { join } from 'node:path';

import Fastify from 'fastify';
import { serializerCompiler, validatorCompiler, type ZodTypeProvider } from 'fastify-type-provider-zod';
import { decodeBase64 } from 'privacy-kit';
import { Server } from 'socket.io';
import tweetnacl from 'tweetnacl';
import { expect, it, onTestFailed, vi } from 'vitest';

import {
    openWorkflowAcceptedSnapshotStoredEnvelopeV1, parseWorkflowStoredContentEnvelopeV1,
    sealTerminalProvisioningV3TokenOnlyPayload,
} from '@happier-dev/protocol';
import {
    bindExternalActionExecutionAuthorizationHttpPathV1, ExternalActionDaemonDispatchRequestSchema,
    EXTERNAL_ACTION_DAEMON_RPC_METHOD_V1,
} from '@happier-dev/protocol/actions/externalActionApi';
import { encodePlainMachineStoredContent, MACHINE_PLAIN_DATA_KEY_MARKER } from '@happier-dev/protocol/machines/machineStoredContent';

import { auth } from '@/app/auth/auth';
import { accountRoutes } from '@/app/api/routes/account/accountRoutes';
import { registerExternalActionRoutes } from '@/app/api/routes/actions/registerExternalActionRoutes';
import { artifactsRoutes } from '@/app/api/routes/artifacts/artifactsRoutes';
import { authRoutes } from '@/app/api/routes/auth/authRoutes';
import { registerWorkflowRunStorageRoutes } from '@/app/api/routes/automations/registerWorkflowRunStorageRoutes';
import { featuresRoutes } from '@/app/api/routes/features/featuresRoutes';
import { kvRoutes } from '@/app/api/routes/kv/kvRoutes';
import { machinesRoutes } from '@/app/api/routes/machines/machinesRoutes';
import { registerSessionListingRoutes } from '@/app/api/routes/session/registerSessionListingRoutes';
import { createExternalActionDaemonDispatcher } from '@/app/api/socket/externalActionDispatcher';
import { enableAuthentication } from '@/app/api/utils/enableAuthentication';
import { initializeServerIdentityCache } from '@/app/serverIdentity/serverIdentity';
import { db } from '@/storage/db';
import { createLightSqliteHarness } from '@/testkit/lightSqliteHarness';

import { runWithServerHttpBaseUrl } from '../../../../cli/src/api/client/serverHttpBaseUrl';
import { verifyExternalActionExecutionAuthorizationCurrent } from '../../../../cli/src/api/externalActionExecutionAuthorization';
import type { RpcHandlerContext } from '../../../../cli/src/api/rpc/types';
import { dispatchCli } from '../../../../cli/src/cli/dispatch';
import { ConnectedServiceRuntimeRegistry } from '../../../../cli/src/daemon/connectedServices/runtimeRegistry/registry';
import { resolveLiveDaemonControlTargetForServer } from '../../../../cli/src/daemon/multiDaemon';
import { readOrCreateInstallationIdentity } from '../../../../cli/src/daemon/identity/store';
import { createRequesterSessionCredentialCustody } from '../../../../cli/src/daemon/sessionEncryption/requesterSessionCredentials';
import { createRequesterSessionControlRuntimeFixture } from '../../../../cli/src/daemon/testkit/requesterSessionControlRuntimeFixture';
import { hasStoredSessionCredentialProvenance, readStoredCredentialsForServerId, writeCredentialsTokenOnlyForServerId, writeDaemonState } from '../../../../cli/src/persistence';
import { registerExternalActionRpcHandler } from '../../../../cli/src/rpc/handlers/externalAction';
import { bootstrapAccountSettingsContext, resetInMemoryAccountSettingsContextForTests } from '../../../../cli/src/settings/accountSettings/bootstrapAccountSettingsContext';
import { captureStdoutJsonOutput } from '../../../../cli/src/testkit/logger/captureOutput';
import { seedTestServerProfile } from '../../../../cli/src/testkit/serverProfiles';

import { TokenStorage } from '../../../../ui/sources/auth/storage/tokenStorage';
import { installWebLockManagerMock } from '../../../../ui/sources/auth/storage/tokenStorage.web.testHelpers';
import { setServerProfileIdentityForUrl } from '../../../../ui/sources/sync/domains/server/serverProfiles';
import { captureLazyActionAccountContext } from '../../../../ui/sources/sync/ops/actions/actionAccountContext';
import { createUiAccountAction } from '../../../../ui/sources/sync/ops/actions/accountActionDeps';

it('preserves exact Workflow starter custody from a paired terminal and an App Account', async () => {
    const home = await createLightSqliteHarness({ tempDirPrefix: 'happier-signed-workflow-start-', initAuth: true, initEncrypt: true,
        env: { AUTH_REQUIRED_LOGIN_PROVIDERS: '', HAPPIER_FEATURE_ENCRYPTION__STORAGE_POLICY: 'optional',
            HAPPIER_FEATURE_E2EE__KEYLESS_ACCOUNTS_ENABLED: 'true',
            HAPPIER_FEATURE_AUTOMATIONS__ENABLED: '1', HAPPIER_FEATURE_WORKFLOWS__ENABLED: '1' } });
    const app = Fastify({ logger: false }).withTypeProvider<ZodTypeProvider>();
    const io = new Server();
    let daemon: Awaited<ReturnType<typeof createRequesterSessionControlRuntimeFixture>> | undefined;
    const previousExitCode = process.exitCode;
    const webLocks = installWebLockManagerMock();
    const outcomes: Array<{ path: string; status: number }> = [];
    onTestFailed(() => console.error('Workflow start Home route outcomes', outcomes));
    try {
        const serverIdentityId = await initializeServerIdentityCache();
        if (!serverIdentityId) throw new Error('Home identity is unavailable');
        const account = await db.account.create({ data: { encryptionMode: 'plain' } });
        const accountToken = await auth.createToken(account.id, undefined, { kind: 'account', authority: 'present_user' });
        const machineId = randomUUID();
        const directory = await realpath(home.baseDir);
        const target = { kind: 'machine', machineId, project: { machineId, directory } } as const;
        const profileId = 'workflow-starter-home';
        const cliHome = join(directory, 'cli');
        await mkdir(cliHome, { mode: 0o700 });
        const forwarded: Array<{ requestId: string | undefined; authentication: string | undefined }> = [];
        let receive: ((request: unknown, context: RpcHandlerContext) => Promise<unknown>) | undefined;
        const dispatch = createExternalActionDaemonDispatcher({
            io,
            // Replace the socket carrier only. Home admission and the daemon's
            // original server-origin RPC handler both consume the production envelope.
            forwardRpc: async ({ method, callParams, authorization }) => {
                expect(method).toBe(`${machineId}:${EXTERNAL_ACTION_DAEMON_RPC_METHOD_V1}`);
                const packet = ExternalActionDaemonDispatchRequestSchema.parse(callParams);
                const binding = packet.executionAuthorization?.binding;
                expect(packet.envelope.target).toEqual(target);
                forwarded.push({ requestId: packet.envelope.requestId,
                    authentication: binding && 'authentication' in binding ? binding.authentication.kind : undefined });
                if (!receive) throw new Error('Daemon RPC receiver is unavailable');
                return { ok: true, result: await receive(callParams, { signal: new AbortController().signal,
                    ...(authorization ? { authorization } : {}) }) };
            },
        });
        app.setValidatorCompiler(validatorCompiler);
        app.setSerializerCompiler(serializerCompiler);
        app.addHook('onResponse', async (request, reply) => {
            outcomes.push({ path: request.url.split('?')[0]!, status: reply.statusCode });
        });
        enableAuthentication(app);
        authRoutes(app); accountRoutes(app); machinesRoutes(app); artifactsRoutes(app); kvRoutes(app);
        featuresRoutes(app); registerSessionListingRoutes(app);
        registerWorkflowRunStorageRoutes(app);
        registerExternalActionRoutes(app, { dispatch });
        const serverUrl = await app.listen({ host: '127.0.0.1', port: 0 });

        const terminal = tweetnacl.box.keyPair();
        const publicKey = Buffer.from(terminal.publicKey).toString('base64');
        const claimSecret = randomBytes(32);
        const pairingResponse = sealTerminalProvisioningV3TokenOnlyPayload({
            terminalEphemeralPublicKey: terminal.publicKey, pairingSecret: randomBytes(32),
            createdAtMs: Date.now(), expiresAtMs: Date.now() + 60_000, randomBytes,
        });
        const requested = await app.inject({ method: 'POST', url: '/v1/auth/request',
            payload: { publicKey, supportsV2: true, claimSecretHash: createHash('sha256').update(claimSecret).digest('base64url') } });
        expect(requested.statusCode).toBe(200);
        const authorized = await app.inject({ method: 'POST', url: '/v1/auth/response',
            headers: { authorization: `Bearer ${accountToken}` },
            payload: { publicKey, responseKind: 'tokenOnly', response: Buffer.from(pairingResponse).toString('base64') } });
        expect(authorized.statusCode).toBe(200);
        const claimed = await app.inject({ method: 'POST', url: '/v1/auth/request/claim',
            payload: { publicKey, claimSecret: claimSecret.toString('base64url') } });
        expect(claimed.statusCode).toBe(200);
        const { token } = claimed.json<{ token: string }>();
        expect(await auth.verifyTokenForRoute(token)).toMatchObject({ userId: account.id, authTokenKind: 'terminal' });

        const credentials = { token, encryption: null, credentialProvenance: 'stored_session' as const };
        daemon = await createRequesterSessionControlRuntimeFixture({
            happyHomeDir: cliHome, activeServerDir: join(cliHome, 'servers', profileId),
            serverId: profileId, serverHttpBaseUrl: serverUrl, machineId, custodianAccountId: account.id, credentials,
            connectedServicesMaterializationBaseDir: join(cliHome, 'connected-services'),
            registry: new ConnectedServiceRuntimeRegistry(), trackedSessions: new Map(), getRequester: () => null,
            resolveQualifiedConnectedAccountV4Support: () => { throw new Error('Unexpected Connected Account resolution'); },
            startup: { resolveCurrentMachineExecutionOriginContext: async () => ({ machineId, serverIdentityId }) },
            beforeStartup: async () => {
                const installation = await readOrCreateInstallationIdentity();
                await db.machine.create({ data: { id: machineId, accountId: account.id, installationId: installation.installationId,
                    installationPublicKey: decodeBase64(installation.publicKey, 'base64url'),
                    metadata: encodePlainMachineStoredContent({}), dataEncryptionKey: decodeBase64(MACHINE_PLAIN_DATA_KEY_MARKER),
                    active: true, lastActiveAt: new Date(), operationProtocolCapabilitiesRevision: 1,
                    operationProtocolCapabilities: { externalActionExecutionAuthorization: { protocolVersions: [1] } } } });
                await seedTestServerProfile({ id: profileId, homeId: serverIdentityId,
                    serverUrl: 'https://workflow-starter.example.test', localServerUrl: serverUrl });
                await writeCredentialsTokenOnlyForServerId(profileId, { token });
            },
        });
        const { installation, runtime } = daemon;
        if (!installation || !runtime.externalActionIngressOwner) throw new Error('Installed daemon Action ingress is unavailable');
        await runWithServerHttpBaseUrl(serverUrl, () => bootstrapAccountSettingsContext({ credentials, mode: 'blocking' }));
        writeDaemonState({ pid: process.pid, httpPort: runtime.controlPort, startedAt: Date.now(),
            startedWithCliVersion: 'fixture', machineId, accountId: account.id });
        expect(await resolveLiveDaemonControlTargetForServer(profileId)).toMatchObject({ machineId, accountId: account.id });
        registerExternalActionRpcHandler({ registerHandler: (_method, handler) => {
            receive = (request, context) => handler(request, context);
        } }, {
            ...runtime.externalActionIngressOwner, machineId,
            resolveAccountId: async () => account.id,
            resolveInstallationId: () => installation.installationId,
            verifyExecutionAuthorization: input => verifyExternalActionExecutionAuthorizationCurrent({ ...input,
                installationId: installation.installationId, privateKey: installation.privateKey, serverHttpBaseUrl: serverUrl }),
        });

        const input = (runId: string) => ({ runId, source: { kind: 'inline', definition: {
            version: 1, inputs: [], defaults: {}, blocks: [{ kind: 'wait', id: 'human',
                document: { text: 'Continue when ready', references: [], attachments: [] } }],
        } } });
        const runCli = async (runId: string, project: readonly string[]) => {
            const output = captureStdoutJsonOutput<unknown>();
            try {
                const args = ['workflow', 'run', 'start', '--server-id', profileId, '--json',
                    '--input-json', JSON.stringify(input(runId)), ...project];
                await dispatchCli({ args, terminalRuntime: null, rawArgv: args });
                return output.json();
            } finally { output.restore(); process.exitCode = previousExitCode; }
        };
        const mintPath = bindExternalActionExecutionAuthorizationHttpPathV1('workflow.run.start');
        const refusedRun = randomUUID();
        expect(await runCli(refusedRun, ['--machine-id', machineId])).toMatchObject({ ok: false, error: { code: 'target_required' } });
        expect(await runCli(refusedRun, [])).toMatchObject({ ok: false, error: { code: 'target_required' } });
        expect(outcomes.filter(({ path }) => path === mintPath)).toEqual([]);
        expect(forwarded).toEqual([]);

        const cliRun = randomUUID();
        const projectFlags = ['--machine-id', machineId, '--project-directory', directory];
        expect(await runCli(cliRun, projectFlags)).toMatchObject({ ok: true, data: { run: { id: cliRun, machineId }, admission: 'created' } });

        const uiProfile = await setServerProfileIdentityForUrl(serverUrl, serverIdentityId);
        if (!uiProfile) throw new Error('App Home identity is unavailable');
        const undoUiCredentials = await TokenStorage.setCredentialsForServerUrlWithRollback(serverUrl, { serverId: uiProfile.id },
            { token: accountToken });
        if (!undoUiCredentials) throw new Error('App Account credential is unavailable');
        const uiRun = randomUUID();
        const uiRequestId = randomUUID();
        try {
            const appAccount = await captureLazyActionAccountContext(uiProfile.id);
            try {
                const execute = createUiAccountAction({ account: appAccount });
                expect(await execute({ actionId: 'workflow.run.start', input: input(uiRun), context: {
                    serverId: appAccount.serverId, runtimeAccountId: account.id, surface: 'ui', authority: 'present_user',
                    actionCaller: { kind: 'host' }, actionRequestId: uiRequestId, externalActionTarget: target,
                } })).toMatchObject({ run: { id: uiRun, machineId }, admission: 'created' });
            } finally { appAccount.dispose(); }
        } finally { await undoUiCredentials.rollback(); }

        expect(outcomes.filter(({ path }) => path === mintPath)).toEqual([{ path: mintPath, status: 200 }, { path: mintPath, status: 200 }]);
        expect(forwarded).toEqual([{ requestId: expect.any(String), authentication: 'terminal' },
            { requestId: uiRequestId, authentication: 'account' }]);
        for (const [runId, request] of [[cliRun, forwarded[0]!], [uiRun, forwarded[1]!]] as const) {
            const row = await db.automationRun.findUniqueOrThrow({ where: { id: runId } });
            const opened = openWorkflowAcceptedSnapshotStoredEnvelopeV1({ mode: 'plain',
                envelope: parseWorkflowStoredContentEnvelopeV1(row.workflowAcceptedSnapshotEnvelope),
                binding: { v: 1, purpose: 'accepted_snapshot', accountId: account.id, runId } });
            expect(opened).toMatchObject({ kind: 'available', content: { workspaceTarget: { project: { machineId, directory } } } });
            if (opened.kind !== 'available') throw new Error('Accepted Workflow snapshot is unavailable');
            expect(opened.content.origin?.authenticatedStarterV1).toEqual({
                requestRef: request.requestId, requester: { accountId: account.id, serverId: serverIdentityId },
            });
        }

        const sessionId = randomUUID();
        const custody = await createRequesterSessionCredentialCustody({ happyHomeDir: cliHome, sessionId,
            attribution: { serverId: profileId, accountId: account.id, machineId, installationId: installation.installationId },
            credentials });
        vi.stubEnv('HAPPIER_SESSION_REQUESTER_CREDENTIAL_FILE', custody.path);
        vi.stubEnv('HAPPIER_SESSION_REQUESTER_SESSION_ID', sessionId);
        try {
            const sessionCredentials = await readStoredCredentialsForServerId(profileId);
            expect(sessionCredentials?.requesterSessionCredentialScope?.requesterSession?.sessionId).toBe(sessionId);
            expect(hasStoredSessionCredentialProvenance(sessionCredentials)).toBe(false);
            const sessionRun = randomUUID();
            expect(await runCli(sessionRun, projectFlags)).toMatchObject({ ok: false,
                error: { code: 'approval_requester_unavailable' } });
            expect(await db.automationRun.findUnique({ where: { id: sessionRun } })).toBeNull();
            expect(forwarded).toHaveLength(2);
            expect(outcomes.filter(({ path }) => path === mintPath)).toHaveLength(2);
        } finally { vi.unstubAllEnvs(); await custody.cleanup(); }
    } finally {
        try { await daemon?.dispose(); }
        finally {
            resetInMemoryAccountSettingsContextForTests();
            webLocks.restore();
            await io.close();
            await app.close();
            await home.close();
        }
    }
}, 180_000);
