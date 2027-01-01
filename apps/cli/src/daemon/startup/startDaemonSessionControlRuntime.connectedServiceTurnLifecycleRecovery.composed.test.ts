import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SESSION_RPC_METHODS } from '@happier-dev/protocol/rpc/methods';

import { createSessionRunnerRestartAdmission } from '@/agent/runtime/session/input/sessionProviderInputAdmissionRpc';
import { RpcHandlerManager } from '@/api/rpc/RpcHandlerManager';
import { configuration, reloadConfiguration } from '@/configuration';
import type { StoredCredentials } from '@/persistence';
import { createSessionRecordFixture } from '@/testkit/backends/sessionFixtures';
import { createEnvKeyScope } from '@/testkit/env/envScope';
import { createTestMetadata } from '@/testkit/backends/sessionMetadata';
import { HAPPIER_CONNECTED_SERVICE_SELECTIONS_ENV_KEY } from '../connectedServices/connectedServiceChildEnvironment';
import {
    enqueueRuntimeAuthFailureReportOutboxItem,
    readRuntimeAuthFailureReportOutboxItems,
    resolveRuntimeAuthFailureReportOutboxDir,
} from '../connectedServices/runtimeAuth/reportOutbox/runtimeAuthFailureReportOutbox';
import * as outboxFileLock from '../connectedServices/runtimeAuth/reportOutbox/runtimeAuthFailureReportOutboxFileLock';
import { withRuntimeAuthFailureReportOutboxFileLock } from '../connectedServices/runtimeAuth/reportOutbox/runtimeAuthFailureReportOutboxFileLock';
import { ConnectedServiceRuntimeRegistry } from '../connectedServices/runtimeRegistry/registry';
import { createDaemonSessionMutationCustody } from '../connectedServices/usageLimitRecovery/createDaemonUsageLimitRecoveryMutationCustody';
import { getConnectedServiceRuntimeAuthAdapter } from '../connectedServices/catalogHooks';
import { startDaemonControlServer } from '../controlServer';
import * as pidSafety from '../pidSafety';
import { writeSessionMarker, type updateSessionMarkerActiveTurn } from '../sessionRegistry';
import type { TrackedSession } from '../types';
import { startDaemonSessionControlRuntime } from './startDaemonSessionControlRuntime';

const hooks = vi.hoisted(() => ({
    onUpdateSessionMarkerActiveTurn: null as ((
        params: Parameters<typeof updateSessionMarkerActiveTurn>[0],
        proceed: () => Promise<boolean>,
    ) => Promise<boolean>) | null,
    onVerifyProviderOutcome: null as ((input: unknown) => Promise<{
        status: 'verified';
        targets: ReadonlyArray<{
            serviceId: string;
            profileId: string | null;
            groupId: string | null;
            groupGeneration: number | null;
            credentialRevision: string;
        }>;
    }>) | null,
    onResolveSessionTransportContext: null as ((input: { idOrPrefix: string }) => Promise<unknown>) | null,
    observeOutboxItemLock: null as ((path: string, finished: Promise<unknown>) => void) | null,
    onCallSessionRpc: null as ((input: { method: string; request: unknown; signal?: AbortSignal }) => Promise<unknown>) | null,
}));

// Replace only the loopback HTTP listener; session control, deferral, and recovery owners stay real.
vi.mock('@/daemon/controlServer', () => ({
    startDaemonControlServer: vi.fn(async () => ({ port: 44329, stop: async () => {} })),
}));

vi.mock('@/daemon/sessionRegistry', async (importOriginal) => {
    const actual = await importOriginal<typeof import('@/daemon/sessionRegistry')>();
    return {
        ...actual,
        updateSessionMarkerActiveTurn: vi.fn(async (params: Parameters<typeof actual.updateSessionMarkerActiveTurn>[0]) => {
            const proceed = () => actual.updateSessionMarkerActiveTurn(params);
            if (hooks.onUpdateSessionMarkerActiveTurn) {
                return await hooks.onUpdateSessionMarkerActiveTurn(params, proceed);
            }
            return await proceed();
        }),
    };
});

vi.mock('@/daemon/connectedServices/catalogHooks', async (importOriginal) => {
    const actual = await importOriginal<typeof import('@/daemon/connectedServices/catalogHooks')>();
    return {
        ...actual,
        getConnectedServiceRuntimeAuthAdapter: vi.fn(async (agentId: Parameters<typeof actual.getConnectedServiceRuntimeAuthAdapter>[0]) => {
            const realAdapter = await actual.getConnectedServiceRuntimeAuthAdapter(agentId);
            if (!hooks.onVerifyProviderOutcome) return realAdapter;
            return {
                ...(realAdapter ?? {
                    classifyRuntimeAuthFailure: () => null,
                    materializeActiveProfile: async () => ({ ok: false as const, errorCode: 'unsupported' }),
                    canHotApply: () => ({ ok: false as const, errorCode: 'unsupported' }),
                    hotApply: async () => ({ ok: false as const, errorCode: 'unsupported' }),
                    probeQuota: async () => ({ ok: false as const, errorCode: 'unsupported' }),
                    refreshActiveProfile: async () => ({ ok: false as const, errorCode: 'unsupported' }),
                }),
                verifyProviderOutcome: async (input: unknown) => await hooks.onVerifyProviderOutcome!(input),
            };
        }),
    };
});

vi.mock('../connectedServices/runtimeAuth/reportOutbox/runtimeAuthFailureReportOutboxFileLock', async (importOriginal) => {
    const actual = await importOriginal<typeof outboxFileLock>();
    return {
        withRuntimeAuthFailureReportOutboxFileLock: <T>(path: string, effect: () => Promise<T>) => {
            const finished = actual.withRuntimeAuthFailureReportOutboxFileLock(path, effect);
            hooks.observeOutboxItemLock?.(path, finished);
            return finished;
        },
    };
});

vi.mock('@/session/services/resolveSessionTransportContext', async (importOriginal) => {
    const actual = await importOriginal<typeof import('@/session/services/resolveSessionTransportContext')>();
    return {
        ...actual,
        resolveSessionTransportContext: vi.fn(async (input: Parameters<typeof actual.resolveSessionTransportContext>[0]) => {
            if (hooks.onResolveSessionTransportContext) {
                return await hooks.onResolveSessionTransportContext({ idOrPrefix: input.idOrPrefix }) as Awaited<ReturnType<typeof actual.resolveSessionTransportContext>>;
            }
            return await actual.resolveSessionTransportContext(input);
        }),
    };
});

vi.mock('@/session/transport/rpc/sessionRpc', async (importOriginal) => {
    const actual = await importOriginal<typeof import('@/session/transport/rpc/sessionRpc')>();
    return {
        ...actual,
        callSessionRpc: vi.fn(async (input: Parameters<typeof actual.callSessionRpc>[0]) => {
            if (hooks.onCallSessionRpc) {
                return await hooks.onCallSessionRpc({
                    method: input.method,
                    request: input.request,
                    signal: input.signal,
                });
            }
            return await actual.callSessionRpc(input);
        }),
    };
});

const CODEX_SERVICE_KEY = 'happier.agent.codex/openai-codex';
const CLAUDE_SERVICE_KEY = 'happier.agent.claude/claude-subscription';
const CODEX_CREDENTIAL_REVISION = 'csr_abcdefghijklmnopqrstuv';
const CLAUDE_CREDENTIAL_REVISION = 'csr_bcdefghijklmnopqrstuvw';
const REPORT_REVISION_1 = 'csr_cdefghijklmnopqrstuvwx';
const REPORT_REVISION_2 = 'csr_defghijklmnopqrstuvwxy';
const REPORT_REVISION_3 = 'csr_efghijklmnopqrstuvwxyz';

const envScope = createEnvKeyScope(['HAPPIER_HOME_DIR']);

afterEach(() => {
    hooks.onUpdateSessionMarkerActiveTurn = null;
    hooks.onVerifyProviderOutcome = null;
    hooks.onResolveSessionTransportContext = null;
    hooks.onCallSessionRpc = null;
    hooks.observeOutboxItemLock = null;
    envScope.restore();
    reloadConfiguration();
    vi.restoreAllMocks();
});

function createDeferred<T = void>() {
    let resolve!: (value: T | PromiseLike<T>) => void;
    let reject!: (reason?: unknown) => void;
    const promise = new Promise<T>((res, rej) => {
        resolve = res;
        reject = rej;
    });
    return { promise, resolve, reject };
}

function observeNextOutboxItemLock(path: string) {
    const started = createDeferred<{ finished: Promise<unknown> }>();
    hooks.observeOutboxItemLock = (itemPath, finished) => {
        if (itemPath !== path) return;
        hooks.observeOutboxItemLock = null;
        started.resolve({ finished });
    };
    return {
        started: started.promise,
        finished: async () => await (await started.promise).finished,
    };
}

function buildRuntimeSelectionEnvRaw(): string {
    return JSON.stringify([
        {
            kind: 'group',
            serviceId: CODEX_SERVICE_KEY,
            groupId: 'codex-pool',
            activeProfileId: 'backup',
            fallbackProfileId: 'primary',
            generation: 2,
            credentialRevision: CODEX_CREDENTIAL_REVISION,
        },
        {
            kind: 'profile',
            serviceId: CLAUDE_SERVICE_KEY,
            profileId: 'primary',
            credentialRevision: CLAUDE_CREDENTIAL_REVISION,
        },
    ]);
}

function buildVerifiedTargets() {
    return [
        {
            serviceId: CODEX_SERVICE_KEY,
            profileId: 'backup',
            groupId: 'codex-pool',
            groupGeneration: 2,
            credentialRevision: CODEX_CREDENTIAL_REVISION,
        },
        {
            serviceId: CLAUDE_SERVICE_KEY,
            profileId: 'primary',
            groupId: null,
            groupGeneration: null,
            credentialRevision: CLAUDE_CREDENTIAL_REVISION,
        },
    ] as const;
}

async function setupControlRuntimeFixture(input: Readonly<{
    sessionId: string;
    pid: number;
    omitProcessIdentity?: boolean;
}>) {
    const home = await mkdtemp(join(tmpdir(), 'happier-turn-lifecycle-recovery-'));
    envScope.patch({ HAPPIER_HOME_DIR: home });
    reloadConfiguration();

    const registry = new ConnectedServiceRuntimeRegistry();
    const selectionsEnvRaw = buildRuntimeSelectionEnvRaw();
    const bindingsRaw = {
        v: 2 as const,
        bindingsByServiceId: {
            [CODEX_SERVICE_KEY]: {
                source: 'connected' as const,
                selection: 'group' as const,
                groupId: 'codex-pool',
                profileId: 'primary',
            },
            [CLAUDE_SERVICE_KEY]: {
                source: 'connected' as const,
                selection: 'profile' as const,
                profileId: 'primary',
            },
        },
    };
    const tracked: TrackedSession = {
        startedBy: 'daemon',
        happySessionId: input.sessionId,
        pid: input.pid,
        sessionRunnerPid: input.pid,
        ...(input.omitProcessIdentity ? {} : {
            processStartTimeMs: 123_456,
            processCommandHash: 'cmd-hash-fixture',
        }),
        happySessionMetadataFromLocalWebhook: createTestMetadata({
            hostPid: input.pid,
            startedBy: 'daemon',
            happyHomeDir: home,
        }),
        spawnOptions: {
            directory: home,
            connectedServices: bindingsRaw,
            environmentVariables: {
                [HAPPIER_CONNECTED_SERVICE_SELECTIONS_ENV_KEY]: selectionsEnvRaw,
            },
        },
    };
    await writeSessionMarker({
        pid: input.pid,
        happySessionId: input.sessionId,
        startedBy: 'daemon',
        processStartTimeMs: tracked.processStartTimeMs,
        processCommandHash: tracked.processCommandHash,
    });

    const pidToTrackedSession = new Map<number, TrackedSession>([[tracked.pid, tracked]]);
    const credentials = {
        token: 'fixture-daemon-token',
        encryption: { type: 'legacy', secret: new Uint8Array(32).fill(1) },
    } satisfies StoredCredentials;
    const mutationCustody = createDaemonSessionMutationCustody({ credentials });

    const runtime = await startDaemonSessionControlRuntime({
        machineId: 'machine-turn-lifecycle-recovery',
        serverId: configuration.activeServerId,
        serverBaseUrl: configuration.apiServerUrl,
        credentials,
        daemonSessionMutationCustody: mutationCustody,
        api: {} as never,
        connectedServiceRuntimeRegistry: registry,
        connectedServicesMaterializationBaseDir: join(home, 'connected-services'),
        getConnectedServiceRefreshCoordinator: () => null,
        getConnectedServiceQuotasCoordinator: () => null,
        pidToTrackedSession,
        pidToAwaiter: new Map(),
        pidToSpawnResultResolver: new Map(),
        pidToSpawnWebhookTimeout: new Map(),
        getApiMachineForSessions: () => null,
        spawnResourceCleanupByPid: new Map(),
        sessionAttachCleanupByPid: new Map(),
        connectedServicesRestartRequestedPids: new Set(),
        startupTerminalRecovery: {
            disconnectedTerminalHostCandidates: [],
            unresolvedTerminalHostSessionIds: [],
        },
        beforeShutdown: async () => {},
        onHappySessionWebhook: async () => {},
        requestShutdown: () => {},
        processEnv: {},
    });

    registry.registerTarget({
        pid: tracked.pid,
        agentId: 'codex',
        sessionId: input.sessionId,
        materializationKey: `csm_${input.sessionId}`,
        connectedServicesBindingsRaw: bindingsRaw,
        connectedServiceSelectionsEnv: {
            [HAPPIER_CONNECTED_SERVICE_SELECTIONS_ENV_KEY]: selectionsEnvRaw,
        },
    });

    const control = vi.mocked(startDaemonControlServer).mock.calls.at(-1)?.[0];
    if (!control) {
        throw new Error('Expected startDaemonControlServer to capture control callbacks');
    }

    const cleanup = async () => {
        await runtime.stopControlServer();
        await mutationCustody.close();
        await rm(home, { recursive: true, force: true });
    };

    return {
        home,
        registry,
        tracked,
        pidToTrackedSession,
        runtime,
        control,
        selectionsEnvRaw,
        cleanup,
    };
}

function buildUsageLimitClassification(input: Readonly<{
    serviceId: string;
    profileId: string;
    groupId: string | null;
    groupGeneration: number | null;
    expectedCredentialRevision: string;
}>) {
    return {
        kind: 'usage_limit' as const,
        limitCategory: 'usage_limit' as const,
        serviceId: input.serviceId,
        profileId: input.profileId,
        groupId: input.groupId,
        groupGeneration: input.groupGeneration,
        expectedCredentialRevision: input.expectedCredentialRevision,
        resetsAtMs: null,
        retryAfterMs: 60_000,
        quotaScope: 'account' as const,
        providerLimitId: null,
        planType: null,
        rateLimits: null,
        source: 'structured_provider_error' as const,
    };
}

function buildCapacityClassification() {
    return {
        kind: 'capacity' as const,
        limitCategory: 'capacity' as const,
        serviceId: CLAUDE_SERVICE_KEY,
        profileId: 'primary',
        groupId: null,
        groupGeneration: null,
        expectedCredentialRevision: CLAUDE_CREDENTIAL_REVISION,
        resetsAtMs: null,
        retryAfterMs: 30_000,
        providerLimitId: null,
        planType: null,
        rateLimits: null,
        source: 'structured_provider_error' as const,
    };
}

describe('startDaemonSessionControlRuntime connected-service turn lifecycle recovery custody', () => {
    it('keeps turn B recovery and pending outbox reports when turn A terminal marker is held and settles after B starts on the same target', async () => {
        let nowMs = 10_000;
        vi.spyOn(Date, 'now').mockImplementation(() => nowMs);

        const fixture = await setupControlRuntimeFixture({
            sessionId: 'sess-hold-a-start-b',
            pid: 9101,
        });
        const verifyCalls = vi.fn(async () => ({
            status: 'verified' as const,
            targets: buildVerifiedTargets(),
        }));
        hooks.onVerifyProviderOutcome = verifyCalls;

        const markerEntered = createDeferred();
        const markerRelease = createDeferred();
        const turnBAdmitted = createDeferred();
        const turnBMarkerRelease = createDeferred();
        let turnATerminal: Promise<unknown> | undefined;
        let turnBBegin: Promise<unknown> | undefined;
        try {
            // Start turn A on target T1.
            await expect(fixture.control.handleConnectedServiceTurnLifecycle!({
                sessionId: 'sess-hold-a-start-b',
                turnId: 'session-turn:turn-a',
                event: 'prompt_or_steer',
            })).resolves.toEqual({
                status: 'continue',
                turnCustody: { status: 'recorded', activeTurnId: 'session-turn:turn-a' },
            });

            // Hold both writes to separate B's live admission from its tracked marker update.
            hooks.onUpdateSessionMarkerActiveTurn = async (params, proceed) => {
                if (params.activeTurnId === null && params.expectedActiveTurnId === 'session-turn:turn-a') {
                    markerEntered.resolve();
                    await markerRelease.promise;
                }
                if (params.activeTurnId === 'session-turn:turn-b') {
                    turnBAdmitted.resolve();
                    await turnBMarkerRelease.promise;
                }
                return await proceed();
            };

            turnATerminal = fixture.control.handleConnectedServiceTurnLifecycle!({
                sessionId: 'sess-hold-a-start-b',
                turnId: 'session-turn:turn-a',
                event: 'assistant_message_end',
                terminalStatus: 'completed',
                connectedServiceSelectionsEnvRaw: fixture.selectionsEnvRaw,
            });
            await markerEntered.promise;

            // B is live in the deferral queue while the tracked marker still belongs to A.
            turnBBegin = fixture.control.handleConnectedServiceTurnLifecycle!({
                sessionId: 'sess-hold-a-start-b',
                turnId: 'session-turn:turn-b',
                event: 'prompt_or_steer',
            });
            await turnBAdmitted.promise;

            // Arm turn B's runtime-auth recovery, capacity temporary throttle, and pending outbox report (same ms!).
            const recoveryB = await fixture.control.runtimeAuthRecoveryScheduler!.beginClassifiedFailure({
                reportId: 'runtime-auth-report:turn-b-held',
                sessionId: 'sess-hold-a-start-b',
                switchesThisTurn: 0,
                classification: buildUsageLimitClassification({
                    serviceId: CODEX_SERVICE_KEY,
                    profileId: 'backup',
                    groupId: 'codex-pool',
                    groupGeneration: 2,
                    expectedCredentialRevision: CODEX_CREDENTIAL_REVISION,
                }),
            });
            expect(recoveryB.status).toBe('scheduled');
            const armedRecoveryB = fixture.control.runtimeAuthRecoveryScheduler!.readForSession('sess-hold-a-start-b')[0]!;

            const throttleResultB = await fixture.control.handleConnectedServiceRuntimeAuthFailure!({
                sessionId: 'sess-hold-a-start-b',
                switchesThisTurn: 0,
                interruptedOriginId: 'session-turn:turn-b',
                resumePromptMode: 'standard',
                classification: buildCapacityClassification(),
            });
            expect(throttleResultB).toMatchObject({ status: 'temporary_retry_armed' });
            const armedThrottleB = fixture.runtime.readTemporaryThrottleRecovery('sess-hold-a-start-b');
            expect(armedThrottleB).toMatchObject({
                status: 'waiting',
                continuation: { interruptedOriginId: 'session-turn:turn-b', recoveryKind: 'capacity' },
            });

            const enqueuedReportB = await enqueueRuntimeAuthFailureReportOutboxItem({
                report: {
                    sessionId: 'sess-hold-a-start-b',
                    switchesThisTurn: 0,
                    classification: buildUsageLimitClassification({
                        serviceId: CODEX_SERVICE_KEY,
                        profileId: 'backup',
                        groupId: 'codex-pool',
                        groupGeneration: 2,
                        expectedCredentialRevision: REPORT_REVISION_1,
                    }),
                },
                nowMs: () => nowMs,
            });
            expect(enqueuedReportB.status).toBe('enqueued');

            // A's marker settles successfully, so its detached settlement must see B's live ownership.
            markerRelease.resolve();
            await expect(turnATerminal).resolves.toEqual({
                status: 'continue',
                turnCustody: { status: 'recorded', activeTurnId: null },
            });
            turnBMarkerRelease.resolve();
            await expect(turnBBegin).resolves.toEqual({
                status: 'continue',
                turnCustody: { status: 'recorded', activeTurnId: 'session-turn:turn-b' },
            });

            // Turn B's active turn, recovery intent, capacity throttle, and pending outbox report all survive.
            expect(fixture.tracked.activeTurnId).toBe('session-turn:turn-b');
            expect(verifyCalls).not.toHaveBeenCalled();
            expect(fixture.control.runtimeAuthRecoveryScheduler!.readForSession('sess-hold-a-start-b')).toMatchObject([
                { attemptId: armedRecoveryB.attemptId, status: 'waiting' },
            ]);
            expect(fixture.runtime.readTemporaryThrottleRecovery('sess-hold-a-start-b')).toMatchObject({
                armedAtMs: armedThrottleB!.armedAtMs,
                issueFingerprint: armedThrottleB!.issueFingerprint,
                status: 'waiting',
            });
            await expect(readRuntimeAuthFailureReportOutboxItems()).resolves.toEqual([
                expect.objectContaining({
                    sessionId: 'sess-hold-a-start-b',
                    updatedAtMs: nowMs,
                }),
            ]);
        } finally {
            markerRelease.resolve();
            turnBMarkerRelease.resolve();
            await Promise.allSettled([turnATerminal, turnBBegin]);
            await fixture.cleanup();
        }
    });

    it('keeps turn B recovery and pending outbox reports when B starts on the same target while A is mid provider-outcome verification', async () => {
        let nowMs = 15_000;
        vi.spyOn(Date, 'now').mockImplementation(() => nowMs);

        const fixture = await setupControlRuntimeFixture({
            sessionId: 'sess-verify-overlap-b',
            pid: 9102,
        });
        const verifyEntered = createDeferred<void>();
        const verifyRelease = createDeferred<void>();
        hooks.onVerifyProviderOutcome = async () => {
            verifyEntered.resolve();
            await verifyRelease.promise;
            return {
                status: 'verified' as const,
                targets: buildVerifiedTargets(),
            };
        };

        try {
            await expect(fixture.control.handleConnectedServiceTurnLifecycle!({
                sessionId: 'sess-verify-overlap-b',
                turnId: 'session-turn:turn-a',
                event: 'prompt_or_steer',
            })).resolves.toEqual({
                status: 'continue',
                turnCustody: { status: 'recorded', activeTurnId: 'session-turn:turn-a' },
            });

            // A's terminal marker completes cleanly and A enters detached provider outcome verification.
            await expect(fixture.control.handleConnectedServiceTurnLifecycle!({
                sessionId: 'sess-verify-overlap-b',
                turnId: 'session-turn:turn-a',
                event: 'assistant_message_end',
                terminalStatus: 'completed',
                connectedServiceSelectionsEnvRaw: fixture.selectionsEnvRaw,
            })).resolves.toEqual({
                status: 'continue',
                turnCustody: { status: 'recorded', activeTurnId: null },
            });
            await verifyEntered.promise;

            // While A is mid-verification, turn B starts on the SAME target T1 and arms recovery + report in the same ms.
            await expect(fixture.control.handleConnectedServiceTurnLifecycle!({
                sessionId: 'sess-verify-overlap-b',
                turnId: 'session-turn:turn-b',
                event: 'prompt_or_steer',
            })).resolves.toEqual({
                status: 'continue',
                turnCustody: { status: 'recorded', activeTurnId: 'session-turn:turn-b' },
            });

            const recoveryB = await fixture.control.runtimeAuthRecoveryScheduler!.beginClassifiedFailure({
                reportId: 'runtime-auth-report:turn-b-verify-overlap',
                sessionId: 'sess-verify-overlap-b',
                switchesThisTurn: 0,
                classification: buildUsageLimitClassification({
                    serviceId: CODEX_SERVICE_KEY,
                    profileId: 'backup',
                    groupId: 'codex-pool',
                    groupGeneration: 2,
                    expectedCredentialRevision: CODEX_CREDENTIAL_REVISION,
                }),
            });
            expect(recoveryB.status).toBe('scheduled');
            const armedRecoveryB = fixture.control.runtimeAuthRecoveryScheduler!.readForSession('sess-verify-overlap-b')[0]!;

            const throttleResultB = await fixture.control.handleConnectedServiceRuntimeAuthFailure!({
                sessionId: 'sess-verify-overlap-b',
                switchesThisTurn: 0,
                interruptedOriginId: 'session-turn:turn-b',
                resumePromptMode: 'standard',
                classification: buildCapacityClassification(),
            });
            expect(throttleResultB).toMatchObject({ status: 'temporary_retry_armed' });

            await enqueueRuntimeAuthFailureReportOutboxItem({
                report: {
                    sessionId: 'sess-verify-overlap-b',
                    switchesThisTurn: 0,
                    classification: buildUsageLimitClassification({
                        serviceId: CODEX_SERVICE_KEY,
                        profileId: 'backup',
                        groupId: 'codex-pool',
                        groupGeneration: 2,
                        expectedCredentialRevision: REPORT_REVISION_1,
                    }),
                },
                nowMs: () => nowMs,
            });

            // Now release A's paused provider verification and let A's detached settlement finish.
            verifyRelease.resolve();
            await new Promise((resolve) => setTimeout(resolve, 30));

            expect(fixture.control.runtimeAuthRecoveryScheduler!.readForSession('sess-verify-overlap-b')).toMatchObject([
                { attemptId: armedRecoveryB.attemptId, status: 'waiting' },
            ]);
            expect(fixture.runtime.readTemporaryThrottleRecovery('sess-verify-overlap-b')).toMatchObject({
                status: 'waiting',
                continuation: { interruptedOriginId: 'session-turn:turn-b', recoveryKind: 'capacity' },
            });
            await expect(readRuntimeAuthFailureReportOutboxItems()).resolves.toEqual([
                expect.objectContaining({
                    sessionId: 'sess-verify-overlap-b',
                    updatedAtMs: nowMs,
                }),
            ]);
        } finally {
            await fixture.cleanup();
        }
    });

    it('does not verify A against a replacement runtime target after its marker settles', async () => {
        const sessionId = 'sess-replaced-target';
        const fixture = await setupControlRuntimeFixture({ sessionId, pid: 9103 });
        const markerEntered = createDeferred();
        const markerRelease = createDeferred();
        let terminal: Promise<unknown> | undefined;

        try {
            await fixture.control.handleConnectedServiceTurnLifecycle!({
                sessionId, turnId: 'session-turn:turn-a', event: 'prompt_or_steer',
            });
            hooks.onUpdateSessionMarkerActiveTurn = async (params, proceed) => {
                if (params.activeTurnId === null) {
                    markerEntered.resolve();
                    await markerRelease.promise;
                }
                return await proceed();
            };
            terminal = fixture.control.handleConnectedServiceTurnLifecycle!({
                sessionId,
                turnId: 'session-turn:turn-a',
                event: 'assistant_message_end',
                terminalStatus: 'completed',
                connectedServiceSelectionsEnvRaw: fixture.selectionsEnvRaw,
            });
            await markerEntered.promise;
            const target = fixture.registry.getBySessionId(sessionId)!;
            fixture.registry.registerTarget({ ...target, materializationKey: 'csm_replacement' });
            expect(fixture.registry.getBySessionId(sessionId)).not.toBe(target);
            vi.mocked(getConnectedServiceRuntimeAuthAdapter).mockClear();

            markerRelease.resolve();
            await expect(terminal).resolves.toEqual({
                status: 'continue',
                turnCustody: { status: 'recorded', activeTurnId: null },
            });
            // An eligible terminal enters the adapter synchronously before awaiting its result.
            expect(getConnectedServiceRuntimeAuthAdapter).not.toHaveBeenCalled();
        } finally {
            markerRelease.resolve();
            await Promise.allSettled([terminal]);
            await fixture.cleanup();
        }
    });

    it('settles deferred abortable restart admission immediately during held turn A marker and preserves A eligible recovery effects when no turn B starts', async () => {
        let nowMs = 20_000;
        vi.spyOn(Date, 'now').mockImplementation(() => nowMs);

        // Spawn a real disposable detached runner process so process-tree capture, SIGTERM delivery,
        // and observePlannedRunnerRetirement execute against a real OS process rather than process.pid.
        const dummyReady = createDeferred<void>();
        const dummyGotSigterm = createDeferred<void>();
        const dummyRunner = spawn(
            process.execPath,
            ['-e', String.raw`process.on('SIGTERM', () => process.stdout.write('GOT_SIGTERM\n')); process.stdout.write('READY\n'); setInterval(() => {}, 60_000);`],
            { detached: true, stdio: ['ignore', 'pipe', 'ignore'] },
        );
        const dummyExited = new Promise<void>((resolve) => {
            dummyRunner.once('close', () => resolve());
        });
        void dummyExited.then(() => {
            dummyReady.reject(new Error('Fixture runner exited before reporting readiness'));
            dummyGotSigterm.reject(new Error('Fixture runner exited before observing SIGTERM'));
        });
        // A failure before restart admission still runs cleanup.
        void dummyGotSigterm.promise.catch(() => {});
        let dummyStdout = '';
        dummyRunner.stdout.on('data', (chunk: Buffer) => {
            dummyStdout += chunk.toString('utf8');
            if (dummyStdout.includes('READY')) dummyReady.resolve();
            if (dummyStdout.includes('GOT_SIGTERM')) dummyGotSigterm.resolve();
        });
        await dummyReady.promise;
        const dummyPid = dummyRunner.pid!;

        const fixture = await setupControlRuntimeFixture({
            sessionId: 'sess-no-b-restart',
            pid: dummyPid,
            omitProcessIdentity: true,
        }).catch(async (error) => {
            dummyRunner.kill('SIGKILL');
            await dummyExited;
            throw error;
        });

        // Wire real abortable restart admission + session-RPC transport boundary.
        const rpc = new RpcHandlerManager({ scopePrefix: 'sess-no-b-restart', encryptionMode: 'plain', logger: () => {} });
        const admission = createSessionRunnerRestartAdmission(() => rpc);
        hooks.onResolveSessionTransportContext = async ({ idOrPrefix }) => ({
            ok: true as const,
            sessionId: idOrPrefix,
            rawSession: createSessionRecordFixture({ id: idOrPrefix, encryptionMode: 'plain' }),
            accountEncryptionCurrentness: {
                mode: 'plain' as const,
                version: 1,
                signingKeyFingerprint: null,
                contentKeyFingerprint: null,
                updatedAt: 1,
                settingsVersion: 7,
            },
            ctx: null,
            mode: 'plain' as const,
        });
        hooks.onCallSessionRpc = async ({ method, request, signal }) => {
            if (method.endsWith(`:${SESSION_RPC_METHODS.SESSION_PROVIDER_INPUT_ADMISSION}`)) {
                if (request && typeof request === 'object' && Reflect.get(request, 'action') === 'activity_read') {
                    return { nativeRuntimeActivity: 'settled', session: 'settled', input: 'settled' };
                }
                expect(request).toMatchObject({ expectedPid: dummyPid });
                return await admission(
                    { ...(request as Record<string, unknown>), expectedPid: process.pid },
                    signal ?? new AbortController().signal,
                );
            }
            if (method.endsWith(`:${SESSION_RPC_METHODS.EXECUTION_RUN_LIST}`)) {
                return { runs: [] };
            }
            return { type: 'no_pending' };
        };

        vi.spyOn(pidSafety, 'isPidSafeHappySessionProcess').mockResolvedValue(true);

        const verifyEntered = createDeferred<void>();
        const verifyRelease = createDeferred<void>();
        hooks.onVerifyProviderOutcome = async () => {
            verifyEntered.resolve();
            await verifyRelease.promise;
            return {
                status: 'verified' as const,
                targets: buildVerifiedTargets(),
            };
        };

        const markerEntered = createDeferred();
        const markerRelease = createDeferred();
        let restartRequest: Promise<{ signaled: boolean }> | undefined;
        let turnATerminal: Promise<unknown> | undefined;
        try {
            // Start turn A and arm A's own eligible pre-admission recovery + capacity throttle.
            await expect(fixture.control.handleConnectedServiceTurnLifecycle!({
                sessionId: 'sess-no-b-restart',
                turnId: 'session-turn:turn-a',
                event: 'prompt_or_steer',
            })).resolves.toEqual({
                status: 'continue',
                turnCustody: { status: 'recorded', activeTurnId: 'session-turn:turn-a' },
            });

            const recoveryA = await fixture.control.runtimeAuthRecoveryScheduler!.beginClassifiedFailure({
                reportId: 'runtime-auth-report:turn-a-eligible',
                sessionId: 'sess-no-b-restart',
                switchesThisTurn: 0,
                classification: buildUsageLimitClassification({
                    serviceId: CODEX_SERVICE_KEY,
                    profileId: 'primary',
                    groupId: 'codex-pool',
                    groupGeneration: 1,
                    expectedCredentialRevision: REPORT_REVISION_1,
                }),
            });
            expect(recoveryA.status).toBe('scheduled');
            await fixture.control.runtimeAuthRecoveryScheduler!.markAwaitingProviderOutcomeProofByKey!({
                sessionId: 'sess-no-b-restart',
                serviceId: CODEX_SERVICE_KEY,
                profileId: 'primary',
                groupId: 'codex-pool',
                expectedAttemptId: recoveryA.status === 'scheduled' ? recoveryA.attemptId : undefined,
                result: {
                    status: 'switch_attempted',
                    result: {
                        status: 'switched',
                        activeProfileId: 'backup',
                        generation: 2,
                        credentialRevision: CODEX_CREDENTIAL_REVISION,
                    },
                },
            });
            const armedRecoveryA = fixture.control.runtimeAuthRecoveryScheduler!.readForSession('sess-no-b-restart')[0]!;
            expect(armedRecoveryA.status).toBe('resumed_awaiting_proof');

            const throttleA = await fixture.control.handleConnectedServiceRuntimeAuthFailure!({
                sessionId: 'sess-no-b-restart',
                switchesThisTurn: 0,
                interruptedOriginId: 'session-turn:turn-a',
                resumePromptMode: 'standard',
                classification: buildCapacityClassification(),
            });
            expect(throttleA).toMatchObject({ status: 'temporary_retry_armed' });
            expect(fixture.runtime.readTemporaryThrottleRecovery('sess-no-b-restart')?.status).toBe('waiting');

            // Request a deferred refresh restart while turn A is still in-flight; it must defer until turn boundary.
            const onSignalFailure = vi.fn();
            restartRequest = fixture.runtime.requestConnectedServiceRefreshRestartSignal({
                pid: fixture.tracked.pid,
                delayMs: 0,
                onSignalFailure,
                restartDiagnostic: {
                    trigger: 'refresh_triggered_restart',
                    sessionId: 'sess-no-b-restart',
                    serviceId: CODEX_SERVICE_KEY,
                    profileId: 'backup',
                    groupId: 'codex-pool',
                    generation: 2,
                },
            });
            // Hold A's marker until the real runner has observed the restart signal.
            hooks.onUpdateSessionMarkerActiveTurn = async (params, proceed) => {
                if (params.activeTurnId === null && params.expectedActiveTurnId === 'session-turn:turn-a') {
                    markerEntered.resolve();
                    await markerRelease.promise;
                }
                return await proceed();
            };

            turnATerminal = fixture.control.handleConnectedServiceTurnLifecycle!({
                sessionId: 'sess-no-b-restart',
                turnId: 'session-turn:turn-a',
                event: 'assistant_message_end',
                terminalStatus: 'completed',
                connectedServiceSelectionsEnvRaw: fixture.selectionsEnvRaw,
            });
            await markerEntered.promise;

            // The request also waits for retirement. SIGTERM proves admission while the marker waits.
            await Promise.race([
                dummyGotSigterm.promise,
                restartRequest.then((result) => {
                    throw new Error(`Restart finished before signal observation: ${JSON.stringify(result)}`);
                }),
            ]);
            expect(onSignalFailure).not.toHaveBeenCalled();

            // Now release A's held marker write and wait for provider verification on runtimeTargetAtAdmission.
            markerRelease.resolve();
            await expect(turnATerminal).resolves.toEqual({
                status: 'continue',
                turnCustody: { status: 'recorded', activeTurnId: null },
            });
            await verifyEntered.promise;

            // Same-ms recovery armed after A's admission is ineligible even before the runner retires.
            const postAdmissionRecovery = await fixture.control.runtimeAuthRecoveryScheduler!.beginClassifiedFailure({
                reportId: 'runtime-auth-report:post-admission-same-ms',
                sessionId: 'sess-no-b-restart',
                switchesThisTurn: 0,
                classification: buildUsageLimitClassification({
                    serviceId: CLAUDE_SERVICE_KEY,
                    profileId: 'primary',
                    groupId: null,
                    groupGeneration: null,
                    expectedCredentialRevision: CLAUDE_CREDENTIAL_REVISION,
                }),
            });
            expect(postAdmissionRecovery.status).toBe('scheduled');

            verifyRelease.resolve();

            await vi.waitFor(() => {
                const intents = fixture.control.runtimeAuthRecoveryScheduler!.readForSession('sess-no-b-restart');
                expect(intents).toEqual(expect.arrayContaining([
                    expect.objectContaining({
                        attemptId: armedRecoveryA.attemptId,
                        serviceId: CODEX_SERVICE_KEY,
                        status: 'recovered',
                    }),
                    expect.objectContaining({
                        serviceId: CLAUDE_SERVICE_KEY,
                        status: 'waiting',
                    }),
                ]));
                expect(fixture.runtime.readTemporaryThrottleRecovery('sess-no-b-restart')).toBeNull();
            });
        } finally {
            markerRelease.resolve();
            verifyRelease.resolve();
            await Promise.allSettled([turnATerminal]);
            // The fixture exercises signal admission and has no replacement runner.
            delete fixture.tracked.spawnOptions;
            dummyRunner.kill('SIGKILL');
            await dummyExited;
            await Promise.allSettled([restartRequest]);
            await fixture.cleanup();
        }
    });

    it('protects eligible pending outbox reports across cancellation cleanup via strict timestamp cutoff, exact report identity, and current turn ownership', async () => {
        let nowMs = 30_000;
        vi.spyOn(Date, 'now').mockImplementation(() => nowMs);

        const fixture = await setupControlRuntimeFixture({
            sessionId: 'sess-cancel-outbox-custody',
            pid: 9104,
        });
        const outboxDir = resolveRuntimeAuthFailureReportOutboxDir();

        const coalescedLockRelease = createDeferred();
        const overlapLockRelease = createDeferred();
        let holdCoalescedLock: Promise<unknown> | undefined;
        let holdOverlapLock: Promise<unknown> | undefined;
        try {
            // Part A (No B): strict < updatedBeforeMs protects same-ms reports and exact expectedItem
            // protects reports coalesced on disk while cancellation cleanup waits on file I/O.
            await expect(fixture.control.handleConnectedServiceTurnLifecycle!({
                sessionId: 'sess-cancel-outbox-custody',
                turnId: 'session-turn:cancel-a1',
                event: 'prompt_or_steer',
            })).resolves.toEqual({
                status: 'continue',
                turnCustody: { status: 'recorded', activeTurnId: 'session-turn:cancel-a1' },
            });

            // All Part A reports are >= 30_000 (prompt_or_steer cutoff) so only A1's cancel at 30_200 evaluates them.
            const oldEligible = await enqueueRuntimeAuthFailureReportOutboxItem({
                report: {
                    sessionId: 'sess-cancel-outbox-custody',
                    switchesThisTurn: 0,
                    classification: buildUsageLimitClassification({
                        serviceId: CODEX_SERVICE_KEY,
                        profileId: 'primary',
                        groupId: 'codex-pool',
                        groupGeneration: 2,
                        expectedCredentialRevision: REPORT_REVISION_1,
                    }),
                },
                nowMs: () => 30_100,
            });
            const sameMsReport = await enqueueRuntimeAuthFailureReportOutboxItem({
                report: {
                    sessionId: 'sess-cancel-outbox-custody',
                    switchesThisTurn: 0,
                    classification: buildUsageLimitClassification({
                        serviceId: CODEX_SERVICE_KEY,
                        profileId: 'primary',
                        groupId: 'codex-pool',
                        groupGeneration: 2,
                        expectedCredentialRevision: REPORT_REVISION_2,
                    }),
                },
                nowMs: () => 30_200,
            });
            const coalescedReport = await enqueueRuntimeAuthFailureReportOutboxItem({
                report: {
                    sessionId: 'sess-cancel-outbox-custody',
                    switchesThisTurn: 0,
                    classification: buildUsageLimitClassification({
                        serviceId: CODEX_SERVICE_KEY,
                        profileId: 'primary',
                        groupId: 'codex-pool',
                        groupGeneration: 2,
                        expectedCredentialRevision: REPORT_REVISION_3,
                    }),
                },
                nowMs: () => 30_150,
            });
            expect(oldEligible.status).toBe('enqueued');
            expect(sameMsReport.status).toBe('enqueued');
            expect(coalescedReport.status).toBe('enqueued');
            if (
                oldEligible.status !== 'enqueued'
                || sameMsReport.status !== 'enqueued'
                || coalescedReport.status !== 'enqueued'
            ) {
                throw new Error('Expected Part A reports to enqueue');
            }

            const coalescedPath = join(outboxDir, `${coalescedReport.item.fileId}.json`);
            const coalescedLockAcquired = createDeferred<void>();
            holdCoalescedLock = withRuntimeAuthFailureReportOutboxFileLock(coalescedPath, async () => {
                coalescedLockAcquired.resolve();
                await coalescedLockRelease.promise;
                // Simulate a concurrent report coalesce modifying the exact file before unlink runs.
                const raw = JSON.parse(await readFile(coalescedPath, 'utf8')) as Record<string, unknown>;
                raw.attemptCount = 2;
                raw.updatedAtMs = 30_250;
                await writeFile(coalescedPath, `${JSON.stringify(raw, null, 2)}\n`, 'utf8');
            });
            await coalescedLockAcquired.promise;
            const coalescedRemoval = observeNextOutboxItemLock(coalescedPath);

            nowMs = 30_200;
            await expect(fixture.control.handleConnectedServiceTurnLifecycle!({
                sessionId: 'sess-cancel-outbox-custody',
                turnId: 'session-turn:cancel-a1',
                event: 'turn_cancelled',
            })).resolves.toEqual({
                status: 'continue',
                turnCustody: { status: 'recorded', activeTurnId: null },
            });

            // Wait until the unlocked older report is removed, proving A1 scanned the outbox and is waiting on coalescedPath.
            await vi.waitFor(async () => {
                const items = await readRuntimeAuthFailureReportOutboxItems();
                expect(items.some((item) => item.reportKey === oldEligible.item.reportKey)).toBe(false);
            });
            coalescedLockRelease.resolve();
            await Promise.all([holdCoalescedLock, coalescedRemoval.finished()]);

            await expect(readRuntimeAuthFailureReportOutboxItems()).resolves.toEqual(
                expect.arrayContaining([
                    expect.objectContaining({
                        reportKey: sameMsReport.item.reportKey,
                        updatedAtMs: 30_200,
                    }),
                    expect.objectContaining({
                        reportKey: coalescedReport.item.reportKey,
                        attemptCount: 2,
                        updatedAtMs: 30_250,
                    }),
                ]),
            );

            // Part B (Overlapping B + backward wall-clock jump): current turn ownership (`shouldRemove`)
            // stops A2's in-flight cancellation cleanup inside the file lock before unlinking.
            nowMs = 40_000;
            await expect(fixture.control.handleConnectedServiceTurnLifecycle!({
                sessionId: 'sess-cancel-outbox-custody',
                turnId: 'session-turn:cancel-a2',
                event: 'prompt_or_steer',
            })).resolves.toEqual({
                status: 'continue',
                turnCustody: { status: 'recorded', activeTurnId: 'session-turn:cancel-a2' },
            });
            // Let A2's prompt_or_steer supersession drain before enqueuing Part B's reports.
            await vi.waitFor(async () => {
                await expect(readRuntimeAuthFailureReportOutboxItems()).resolves.toEqual([]);
            });

            const lockedBeforeOverlap = await enqueueRuntimeAuthFailureReportOutboxItem({
                report: {
                    sessionId: 'sess-cancel-outbox-custody',
                    switchesThisTurn: 0,
                    classification: buildUsageLimitClassification({
                        serviceId: CODEX_SERVICE_KEY,
                        profileId: 'primary',
                        groupId: 'codex-pool',
                        groupGeneration: 2,
                        expectedCredentialRevision: REPORT_REVISION_1,
                    }),
                },
                nowMs: () => 40_100,
            });
            expect(lockedBeforeOverlap.status).toBe('enqueued');
            if (lockedBeforeOverlap.status !== 'enqueued') {
                throw new Error('Expected lockedBeforeOverlap report to enqueue');
            }

            const overlapPath = join(outboxDir, `${lockedBeforeOverlap.item.fileId}.json`);
            const overlapLockAcquired = createDeferred<void>();
            holdOverlapLock = withRuntimeAuthFailureReportOutboxFileLock(overlapPath, async () => {
                overlapLockAcquired.resolve();
                await overlapLockRelease.promise;
            });
            await overlapLockAcquired.promise;
            const overlapRemoval = observeNextOutboxItemLock(overlapPath);

            // Cancel A2 at t=40_200; its cleanup selects lockedBeforeOverlap (40_100 < 40_200) and blocks on the file lock.
            nowMs = 40_200;
            await expect(fixture.control.handleConnectedServiceTurnLifecycle!({
                sessionId: 'sess-cancel-outbox-custody',
                turnId: 'session-turn:cancel-a2',
                event: 'turn_cancelled',
            })).resolves.toEqual({
                status: 'continue',
                turnCustody: { status: 'recorded', activeTurnId: null },
            });
            await overlapRemoval.started;

            // Turn B starts with a backward wall-clock jump (t=40_050 < A2's 40_200 cutoff) and enqueues its own report.
            nowMs = 40_050;
            await expect(fixture.control.handleConnectedServiceTurnLifecycle!({
                sessionId: 'sess-cancel-outbox-custody',
                turnId: 'session-turn:turn-b',
                event: 'prompt_or_steer',
            })).resolves.toEqual({
                status: 'continue',
                turnCustody: { status: 'recorded', activeTurnId: 'session-turn:turn-b' },
            });
            const turnBBackwardClockReport = await enqueueRuntimeAuthFailureReportOutboxItem({
                report: {
                    sessionId: 'sess-cancel-outbox-custody',
                    switchesThisTurn: 0,
                    classification: buildUsageLimitClassification({
                        serviceId: CODEX_SERVICE_KEY,
                        profileId: 'primary',
                        groupId: 'codex-pool',
                        groupGeneration: 2,
                        expectedCredentialRevision: REPORT_REVISION_2,
                    }),
                },
                nowMs: () => 40_050,
            });
            expect(turnBBackwardClockReport.status).toBe('enqueued');
            if (turnBBackwardClockReport.status !== 'enqueued') {
                throw new Error('Expected turnBBackwardClockReport to enqueue');
            }

            // Release the file lock; A2's cleanup re-checks `shouldRemove` inside the lock and refuses to unlink.
            overlapLockRelease.resolve();
            await Promise.all([holdOverlapLock, overlapRemoval.finished()]);

            const remaining = await readRuntimeAuthFailureReportOutboxItems();
            expect(remaining).toEqual(expect.arrayContaining([
                expect.objectContaining({
                    reportKey: lockedBeforeOverlap.item.reportKey,
                    updatedAtMs: 40_100,
                }),
                expect.objectContaining({
                    reportKey: turnBBackwardClockReport.item.reportKey,
                    updatedAtMs: 40_050,
                }),
            ]));
        } finally {
            coalescedLockRelease.resolve();
            overlapLockRelease.resolve();
            await Promise.allSettled([holdCoalescedLock, holdOverlapLock]);
            await fixture.cleanup();
        }
    });
});
