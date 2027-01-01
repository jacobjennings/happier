import {
    SESSION_SERVER_START_DAEMON_RPC_METHOD_V1,
    convertContentPublicKeyFingerprintToAccountEncryptionMigrateKeyFingerprintV1,
    createAccountScopedCryptoMaterialSnapshotV1,
    sealAutomationSessionStartRequestEnvelopeV1,
    SessionSpawnNewInputV2Schema,
    type AccountEncryptionCurrentnessResponse,
    type AccountScopedCryptoMaterialSnapshotV1,
    type SessionServerStartDispatchRequestV1,
} from "@happier-dev/protocol";
import { describe, expect, it, vi } from "vitest";

import type { RpcHandler, RpcHandlerRegistrar } from '@/api/rpc/types';
import { createAccountEncryptionCurrentnessFixture } from '@/testkit/backends/sessionFixtures';
import type { SessionLifecycleActionHandler } from '@/session/actions/lifecycle/sessionLifecycleTypes';

import { createServer, type Server } from 'node:http';
import { AccountProfileSchema } from '@happier-dev/protocol/account/profile';
import { configuration } from '@/configuration';
import { withConfiguredDaemonTestHome } from '@/daemon/testkit/fakeDaemonLifecycle.testkit';
import { resetActiveAccountSettingsSnapshotForTests } from '@/settings/accountSettings/activeAccountSettingsSnapshot';
import { createAvailableSessionSpawnMachineSnapshot } from '@/testkit/backends/apiSessionSocketHarness';

import {
    registerSessionServerStartRpcHandler,
} from "./sessionServerStart";
import { registerMachineSessionServerStartRpcHandler } from './sessionServerStartMachineBinding';
import { createMachineSessionServerStartSpawnLifecycleTransport } from './sessionServerStartLifecycleAdapter';

const plainCurrentness: AccountEncryptionCurrentnessResponse = createAccountEncryptionCurrentnessFixture({
    mode: "plain",
    version: 7,
    updatedAt: 7,
});

const plainSpawnInput = {
    creationKey: "automation-run:run-1",
    executionTarget: { serverId: "server-1", machineId: "machine-1" },
    directory: { kind: "path", path: "/workspace/project" },
    organizationPlacement: { folderId: null, tagIds: [] },
    agentTarget: {
        kind: "agent",
        identity: { pluginId: "happier.agent.codex", localId: "codex" },
    },
    initialInput: { text: "Start the automation task." },
};

const validatedPlainSpawnInput = SessionSpawnNewInputV2Schema.parse(plainSpawnInput);

const lifecycleSpawnRequest = {
    directory: '/workspace/project',
    machineId: 'machine-1',
    backendTarget: { kind: 'backend', backendId: 'codex', sourceKind: 'built_in' },
} as const;

const request: SessionServerStartDispatchRequestV1 = {
    v: 1,
    kind: "session.serverStart.dispatch",
    target: {
        accountId: "account-1",
        machineId: "machine-1",
        machineInstallationId: "installation-1",
    },
    start: {
        automationId: "automation-1",
        runId: "run-1",
        attempt: 3,
        claimedByMachineId: "machine-source",
        cause: { kind: "manual", invokedAt: 1 },
        accountCurrentness: {
            mode: "plain",
            version: 7,
            contentKeyFingerprint: null,
        },
        requestEnvelope: {
            t: "plain",
            v: plainSpawnInput,
        },
    },
};

function createRegistration(overrides?: Readonly<{
    accountId?: string | null;
    installationId?: string | null;
    currentness?: readonly AccountEncryptionCurrentnessResponse[];
    material?: AccountScopedCryptoMaterialSnapshotV1 | null;
    resolveCurrentness?: (signal?: AbortSignal) => Promise<AccountEncryptionCurrentnessResponse>;
    afterExecute?: () => void;
}>) {
    const handlers = new Map<string, RpcHandler>();
    const registrar: RpcHandlerRegistrar = {
        registerHandler(method, handler) {
            handlers.set(method, handler);
        },
    };
    const executeSessionStart = vi.fn(async () => {
        const result = {
            type: "success" as const,
            disposition: "created" as const,
            sessionId: "session-1",
            executionTarget: { serverId: "server-1", machineId: "machine-1" },
            organizationPlacement: { folderId: null, tagIds: [] },
            initialInput: { status: "accepted" as const, localId: "local-1" },
        };
        overrides?.afterExecute?.();
        return result;
    });
    const currentness = overrides?.currentness ?? [plainCurrentness];
    let currentnessIndex = 0;
    registerSessionServerStartRpcHandler(registrar, {
        machineId: "machine-1",
        resolveAccountId: async () => overrides?.accountId === undefined ? "account-1" : overrides.accountId,
        resolveInstallationId: () => overrides?.installationId === undefined ? "installation-1" : overrides.installationId,
        resolveAccountEncryptionCurrentness: overrides?.resolveCurrentness
            ?? (async () => currentness[Math.min(currentnessIndex++, currentness.length - 1)]!),
        resolveAccountEncryptionMaterial: async () => overrides?.material ?? null,
        executeSessionStart,
    });
    const handler = handlers.get(SESSION_SERVER_START_DAEMON_RPC_METHOD_V1);
    if (!handler) throw new Error("expected Session server-start handler");
    return { handler, executeSessionStart };
}

describe("registerSessionServerStartRpcHandler", () => {
    it("opens only the plain V2 envelope after exact target/currentness checks and stamps Automation provenance", async () => {
        const controller = new AbortController();
        const { handler, executeSessionStart } = createRegistration();
        const requestEnvelope = request.start.requestEnvelope;
        if (requestEnvelope.t !== 'plain') throw new Error('expected a plain request envelope fixture');

        await expect(handler(request, { signal: controller.signal })).resolves.toEqual({
            type: "success",
            disposition: "created",
            sessionId: "session-1",
            executionTarget: { serverId: "server-1", machineId: "machine-1" },
            organizationPlacement: { folderId: null, tagIds: [] },
            initialInput: { status: "accepted", localId: "local-1" },
        });
        expect(executeSessionStart).toHaveBeenCalledWith(
            requestEnvelope.v,
            {
                signal: controller.signal,
                actionCaller: {
                    kind: "automationRun",
                    automationId: "automation-1",
                    runId: "run-1",
                    cause: { kind: "manual", invokedAt: 1 },
                },
            },
        );
    });

    it('preserves a committed Session result when cancellation wins after the local creation owner returns', async () => {
        const controller = new AbortController();
        const { handler, executeSessionStart } = createRegistration({
            afterExecute: () => controller.abort(new Error('Automation Run cancelled after Session commit')),
        });

        await expect(handler(request, { signal: controller.signal })).resolves.toEqual({
            type: 'success',
            disposition: 'created',
            sessionId: 'session-1',
            executionTarget: { serverId: 'server-1', machineId: 'machine-1' },
            organizationPlacement: { folderId: null, tagIds: [] },
            initialInput: { status: 'accepted', localId: 'local-1' },
        });
        expect(executeSessionStart).toHaveBeenCalledTimes(1);
    });

    it("opens the byte-21 E2EE envelope only at the exact target after material/currentness admission", async () => {
        const material = createAccountScopedCryptoMaterialSnapshotV1({
            accountEncryptionMode: 'e2ee',
            material: { type: 'legacy', secret: new Uint8Array(32).fill(33) },
        });
        const currentness: AccountEncryptionCurrentnessResponse = createAccountEncryptionCurrentnessFixture({
            mode: 'e2ee',
            version: 7,
            signingKeyFingerprint: null,
            contentKeyFingerprint:
                convertContentPublicKeyFingerprintToAccountEncryptionMigrateKeyFingerprintV1(
                    material.contentPublicKeyFingerprint,
                ),
            updatedAt: 7,
        });
        const plainEnvelope = request.start.requestEnvelope;
        if (plainEnvelope.t !== 'plain') throw new Error('expected plain V2 fixture');
        const encryptedRequest: SessionServerStartDispatchRequestV1 = {
            ...request,
            start: {
                ...request.start,
                accountCurrentness: {
                    mode: 'e2ee',
                    version: currentness.version,
                    contentKeyFingerprint: currentness.contentKeyFingerprint,
                },
                requestEnvelope: sealAutomationSessionStartRequestEnvelopeV1({
                    mode: 'e2ee',
                    input: validatedPlainSpawnInput,
                    material: material.material,
                    randomBytes: (length) => new Uint8Array(length).fill(34),
                }),
            },
        };
        const { handler, executeSessionStart } = createRegistration({
            currentness: [currentness, currentness],
            material,
        });

        await expect(handler(encryptedRequest)).resolves.toEqual(expect.objectContaining({
            type: 'success',
            sessionId: 'session-1',
        }));
        expect(executeSessionStart).toHaveBeenCalledWith(
            plainEnvelope.v,
            expect.objectContaining({
                actionCaller: expect.objectContaining({ kind: 'automationRun' }),
            }),
        );
    });

    it("refuses E2EE Session creation before local dispatch when current Account material is absent", async () => {
        const material = createAccountScopedCryptoMaterialSnapshotV1({
            accountEncryptionMode: 'e2ee',
            material: { type: 'legacy', secret: new Uint8Array(32).fill(35) },
        });
        const currentness: AccountEncryptionCurrentnessResponse = createAccountEncryptionCurrentnessFixture({
            mode: 'e2ee',
            version: 7,
            signingKeyFingerprint: null,
            contentKeyFingerprint:
                convertContentPublicKeyFingerprintToAccountEncryptionMigrateKeyFingerprintV1(
                    material.contentPublicKeyFingerprint,
                ),
            updatedAt: 7,
        });
        const plainEnvelope = request.start.requestEnvelope;
        if (plainEnvelope.t !== 'plain') throw new Error('expected plain V2 fixture');
        const encryptedRequest: SessionServerStartDispatchRequestV1 = {
            ...request,
            start: {
                ...request.start,
                accountCurrentness: {
                    mode: 'e2ee',
                    version: currentness.version,
                    contentKeyFingerprint: currentness.contentKeyFingerprint,
                },
                requestEnvelope: sealAutomationSessionStartRequestEnvelopeV1({
                    mode: 'e2ee',
                    input: validatedPlainSpawnInput,
                    material: material.material,
                    randomBytes: (length) => new Uint8Array(length).fill(36),
                }),
            },
        };
        const { handler, executeSessionStart } = createRegistration({
            currentness: [currentness],
            material: null,
        });

        await expect(handler(encryptedRequest)).resolves.toEqual({
            type: 'error',
            code: 'target_unavailable',
            retryable: true,
        });
        expect(executeSessionStart).not.toHaveBeenCalled();
    });

    it.each([
        ["wrong Account", { accountId: "account-2" }],
        ["wrong installation", { installationId: "installation-2" }],
    ])("rejects %s before opening or creating", async (_label, overrides) => {
        const { handler, executeSessionStart } = createRegistration(overrides);

        await expect(handler(request)).resolves.toEqual({
            type: "error",
            code: "target_unavailable",
            retryable: true,
        });
        expect(executeSessionStart).not.toHaveBeenCalled();
    });

    it("rechecks Account currentness immediately before the local create entrypoint", async () => {
        const { handler, executeSessionStart } = createRegistration({
            currentness: [
                plainCurrentness,
                { ...plainCurrentness, version: 8, updatedAt: 8 },
            ],
        });

        await expect(handler(request)).resolves.toEqual({
            type: "error",
            code: "target_unavailable",
            retryable: true,
        });
        expect(executeSessionStart).not.toHaveBeenCalled();
    });

    it("rejects an opaque V2 request whose target does not match the server-stamped machine", async () => {
        const { handler, executeSessionStart } = createRegistration();
        await expect(handler({
            ...request,
            start: {
                ...request.start,
                requestEnvelope: {
                    t: "plain",
                    v: {
                        ...plainSpawnInput,
                        executionTarget: { serverId: "server-1", machineId: "machine-2" },
                    },
                },
            },
        })).resolves.toEqual({
            type: "error",
            code: "invalid_input",
            retryable: false,
        });
        expect(executeSessionStart).not.toHaveBeenCalled();
    });

    it("rejects an opened V2 request whose creation key is not bound to the stamped Run", async () => {
        const { handler, executeSessionStart } = createRegistration();
        await expect(handler({
            ...request,
            start: {
                ...request.start,
                requestEnvelope: {
                    t: "plain",
                    v: {
                        ...plainSpawnInput,
                        creationKey: "automation-run:another-run",
                    },
                },
            },
        })).resolves.toEqual({
            type: "error",
            code: "invalid_input",
            retryable: false,
        });
        expect(executeSessionStart).not.toHaveBeenCalled();
    });

    it("keeps malformed E2EE carrier bytes closed", async () => {
        const { handler, executeSessionStart } = createRegistration();

        await expect(handler({
            ...request,
            start: {
                ...request.start,
                requestEnvelope: { t: "encrypted", c: "ciphertext" },
            },
        })).resolves.toEqual({
            type: "error",
            code: "invalid_input",
            retryable: false,
        });
        expect(executeSessionStart).not.toHaveBeenCalled();
    });

    it("honors cancellation before it opens or invokes the local creation owner", async () => {
        const controller = new AbortController();
        controller.abort();
        const { handler, executeSessionStart } = createRegistration();

        await expect(handler(request, { signal: controller.signal })).resolves.toEqual({
            type: "error",
            code: "cancelled",
            retryable: true,
        });
        expect(executeSessionStart).not.toHaveBeenCalled();
    });

    it("reports cancellation when the currentness read is interrupted", async () => {
        const controller = new AbortController();
        const { handler, executeSessionStart } = createRegistration({
            resolveCurrentness: async (signal) => {
                controller.abort(new Error("run cancelled during currentness read"));
                signal?.throwIfAborted();
                return plainCurrentness;
            },
        });

        await expect(handler(request, { signal: controller.signal })).resolves.toEqual({
            type: "error",
            code: "cancelled",
            retryable: true,
        });
        expect(executeSessionStart).not.toHaveBeenCalled();
    });
});

describe('createMachineSessionServerStartSpawnLifecycleTransport', () => {
    it('keeps cancellation authoritative before the lifecycle owner can commit', async () => {
        const controller = new AbortController();
        controller.abort(new Error('Automation Run cancelled before Session creation'));
        const directTargetTransport = createMachineSessionServerStartSpawnLifecycleTransport({
            spawnLifecycleHandler: async () => {
                throw new Error('lifecycle owner must not run after pre-commit cancellation');
            },
        });

        await expect(directTargetTransport.spawn(
            lifecycleSpawnRequest,
            { signal: controller.signal },
        )).rejects.toBe(controller.signal.reason);
    });

    it('preserves a committed Session returned by the lifecycle binding when cancellation wins after commit', async () => {
        const controller = new AbortController();
        const spawnLifecycleHandler: SessionLifecycleActionHandler = async () => {
            controller.abort(new Error('Automation Run cancelled after Session commit'));
            return {
                type: 'success' as const,
                sessionId: 'session-committed',
                sessionCreationOutcome: {
                    disposition: 'created' as const,
                    organizationPlacement: { folderId: null, tagIds: [] },
                },
            };
        };
        const directTargetTransport = createMachineSessionServerStartSpawnLifecycleTransport({
            spawnLifecycleHandler,
        });

        await expect(directTargetTransport.spawn(
            lifecycleSpawnRequest,
            { signal: controller.signal },
        )).resolves.toEqual({
            type: 'success',
            sessionId: 'session-committed',
            sessionCreationOutcome: {
                disposition: 'created',
                organizationPlacement: { folderId: null, tagIds: [] },
            },
        });
    });

    it('does not turn an identity-less lifecycle result into a committed Session after cancellation', async () => {
        const controller = new AbortController();
        const spawnLifecycleHandler: SessionLifecycleActionHandler = async () => {
            controller.abort(new Error('Automation Run cancelled before Session commit'));
            return {
                type: 'error' as const,
                errorCode: 'invalid_request',
                errorMessage: 'Session was not committed',
            };
        };
        const directTargetTransport = createMachineSessionServerStartSpawnLifecycleTransport({
            spawnLifecycleHandler,
        });

        await expect(directTargetTransport.spawn(
            lifecycleSpawnRequest,
            { signal: controller.signal },
        )).rejects.toBe(controller.signal.reason);
    });

    it('does not treat a blank Session identity as committed after cancellation', async () => {
        const controller = new AbortController();
        const spawnLifecycleHandler: SessionLifecycleActionHandler = async () => {
            controller.abort(new Error('Automation Run cancelled before Session identity was known'));
            return {
                type: 'success' as const,
                sessionId: '  ',
            };
        };
        const directTargetTransport = createMachineSessionServerStartSpawnLifecycleTransport({
            spawnLifecycleHandler,
        });

        await expect(directTargetTransport.spawn(
            lifecycleSpawnRequest,
            { signal: controller.signal },
        )).rejects.toBe(controller.signal.reason);
    });
});

describe('registerMachineSessionServerStartRpcHandler', () => {
    it('projects nonempty folderId placement through session.spawn_new and returns the settled private receipt', async () => {
        const sessionId = 'session-auto-1';
        const placement = { folderId: 'sec_auto', tagIds: ['tag_auto_1', 'tag_auto_2'] };
        const token = `header.${Buffer.from(JSON.stringify({ sub: 'account-1' })).toString('base64url')}.signature`;
        let workspaceDir = '/workspace/project';
        const server: Server = createServer((req, res) => {
            const url = new URL(req.url ?? '/', `http://${req.headers.host ?? '127.0.0.1'}`);
            res.setHeader('content-type', 'application/json');
            if (req.method === 'GET' && url.pathname === '/v1/account/profile') {
                res.end(JSON.stringify(AccountProfileSchema.parse({ id: 'account-1' })));
                return;
            }
            if (req.method === 'GET' && url.pathname === '/v2/account/settings') {
                res.end(JSON.stringify({ version: 1, content: { t: 'plain', v: {} } }));
                return;
            }
            if (req.method === 'GET' && url.pathname === '/v2/account/settings/history') {
                res.end(JSON.stringify({ snapshots: [] }));
                return;
            }
            if (req.method === 'GET' && url.pathname === '/v1/account/encryption') {
                res.end(JSON.stringify({ mode: 'plain', updatedAt: 7 }));
                return;
            }
            if (req.method === 'GET' && url.pathname === '/v1/account/encryption/currentness') {
                res.end(JSON.stringify(plainCurrentness));
                return;
            }
            if (req.method === 'GET' && url.pathname === '/v1/machines/machine-1') {
                res.end(JSON.stringify({ machine: createAvailableSessionSpawnMachineSnapshot('machine-1') }));
                return;
            }
            if (req.method === 'POST' && url.pathname === '/v2/sessions/lookup-by-tags') {
                res.end(JSON.stringify({ sessions: [] }));
                return;
            }
            if (req.method === 'GET' && url.pathname === `/v2/sessions/${sessionId}`) {
                res.end(JSON.stringify({
                    session: {
                        id: sessionId,
                        seq: 1,
                        createdAt: 1,
                        updatedAt: 2,
                        active: true,
                        activeAt: 2,
                        archivedAt: null,
                        metadata: JSON.stringify({ path: workspaceDir, host: 'machine-1' }),
                        metadataVersion: 1,
                        agentState: null,
                        agentStateVersion: 0,
                        pendingCount: 0,
                        pendingVersion: 0,
                        dataEncryptionKey: null,
                        encryptionMode: 'plain',
                        share: null,
                    },
                }));
                return;
            }
            if (req.method === 'GET' && url.pathname.startsWith('/v1/account/entity-rows/')) {
                const purposes = url.pathname.endsWith('/connected-accounts/purposes');
                res.end(JSON.stringify({
                    status: 'present',
                    revision: 1,
                    content: {
                        t: 'plain',
                        v: purposes ? { key: 'purposes', value: { v: 1, bindings: [] } } : { v: 1, entries: [] },
                    },
                }));
                return;
            }
            res.statusCode = 404;
            res.end(JSON.stringify({ error: 'not_found' }));
        });
        await new Promise<void>((resolve) => {
            server.listen(0, '127.0.0.1', () => resolve());
        });
        const address = server.address();
        if (!address || typeof address === 'string') {
            server.close();
            throw new Error('Failed to bind local Home test server');
        }
        try {
            resetActiveAccountSettingsSnapshotForTests();
            await withConfiguredDaemonTestHome({
                prefix: 'happier-server-start-placement-',
                env: {
                    HAPPIER_SERVER_URL: `http://127.0.0.1:${address.port}`,
                    HAPPIER_WEBAPP_URL: 'http://127.0.0.1:3000',
                },
            }, async ({ homeDir }) => {
                workspaceDir = homeDir;
                const serverId = configuration.activeServerId;
                const handlers = new Map<string, RpcHandler>();
                const registrar: RpcHandlerRegistrar = {
                    registerHandler(method, handler) {
                        handlers.set(method, handler);
                    },
                };
                const spawnLifecycleHandler = vi.fn<SessionLifecycleActionHandler>(async () => ({
                    type: 'success' as const,
                    sessionId,
                    sessionCreationOutcome: {
                        disposition: 'created' as const,
                        organizationPlacement: placement,
                    },
                }));
                registerMachineSessionServerStartRpcHandler(registrar, {
                    machineId: 'machine-1',
                    token,
                    readCredentials: async () => ({ token, encryption: null }),
                    resolveAccountId: async () => 'account-1',
                    resolveInstallationId: () => 'installation-1',
                    resolveAccountEncryptionCurrentness: async () => plainCurrentness,
                    spawnLifecycleHandler,
                });
                const handler = handlers.get(SESSION_SERVER_START_DAEMON_RPC_METHOD_V1);
                if (!handler) throw new Error('expected bound Session server-start handler');

                const spawnInput = {
                    creationKey: 'automation-run:run-1',
                    executionTarget: { serverId, machineId: 'machine-1' },
                    directory: { kind: 'path' as const, path: homeDir },
                    organizationPlacement: placement,
                    agentTarget: {
                        kind: 'agent' as const,
                        identity: { pluginId: 'happier.agent.codex', localId: 'codex' },
                    },
                };
                const settlement = await handler({
                    ...request,
                    start: {
                        ...request.start,
                        requestEnvelope: { t: 'plain', v: spawnInput },
                    },
                });
                expect(settlement).toEqual({
                    type: 'success',
                    disposition: 'created',
                    sessionId,
                    executionTarget: { serverId, machineId: 'machine-1' },
                    organizationPlacement: placement,
                    initialInput: { status: 'notRequested' },
                });
                expect(spawnLifecycleHandler).toHaveBeenCalledTimes(1);
                expect(spawnLifecycleHandler.mock.calls[0]?.[0]).toMatchObject({
                    directory: homeDir,
                    machineId: 'machine-1',
                    sessionCreationCorrespondence: {
                        recipe: {
                            organization: placement,
                        },
                    },
                });
            });
        } finally {
            resetActiveAccountSettingsSnapshotForTests();
            await new Promise<void>((resolve) => server.close(() => resolve()));
        }
    });
});
