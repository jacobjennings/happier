import { randomUUID } from "node:crypto";

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Server, Socket } from "socket.io";

import { RPC_ERROR_CODES, RPC_ERROR_MESSAGES, RPC_METHODS } from "@happier-dev/protocol/rpc";
import { SOCKET_RPC_EVENTS } from "@happier-dev/protocol/socketRpc";

import { createSessionPublisherPresence } from "@/app/presence/sessionPublisherPresence";
import { db } from "@/storage/db";
import { createLightSqliteHarness, type LightSqliteHarness } from "@/testkit/lightSqliteHarness";

import { createFakeSocket, triggerSocketHandler } from "../testkit/socketHarness";
import { rpcHandler } from "./rpcHandler";

describe("explicit machine stop RPC on SQLite", () => {
    let harness: LightSqliteHarness;

    beforeAll(async () => {
        harness = await createLightSqliteHarness({
            tempDirPrefix: "happier-explicit-stop-rpc-",
            initAuth: false,
            initEncrypt: false,
            initFiles: false,
        });
    });
    beforeEach(() => harness.resetEnv());
    afterAll(async () => await harness.close());

    async function seed() {
        const owner = await db.account.create({
            data: { publicKey: `pk-${randomUUID()}` },
            select: { id: true },
        });
        const machineId = `machine-${randomUUID()}`;
        await db.machine.create({
            data: { id: machineId, accountId: owner.id, metadata: "{}" },
        });
        const session = await db.session.create({
            data: {
                accountId: owner.id,
                tag: `session-${randomUUID()}`,
                metadata: "{}",
                active: false,
                runtimeActivityState: "unknown",
                runtimeActivityActiveCount: 0,
                runtimeActivityRevision: 0n,
            },
            select: { id: true },
        });
        await db.accessKey.create({
            data: { accountId: owner.id, machineId, sessionId: session.id, data: "encrypted" },
        });
        const presence = createSessionPublisherPresence();
        const registered = await presence.registerPublisher({
            socket: {},
            binding: { accountId: owner.id, machineId, sessionId: session.id },
            completeActivitySnapshot: { state: "active", activeCount: 1 },
        });
        if (registered.status !== "registered") throw new Error("expected publisher registration");
        return { owner, machineId, session, presence, publisherGeneration: Number(registered.publisherGeneration) };
    }

    async function callStop(params: Readonly<{
        targetResponse: unknown;
        beforeResponse?: () => Promise<void>;
        methodName?: typeof RPC_METHODS.STOP_SESSION | typeof RPC_METHODS.STOP_SESSION_FENCED;
        expectedPublisherGeneration?: number;
        beforeCall?: (seeded: Awaited<ReturnType<typeof seed>>) => Promise<void>;
    }>) {
        const seeded = await seed();
        await params.beforeCall?.(seeded);
        const method = `${seeded.machineId}:${params.methodName ?? RPC_METHODS.STOP_SESSION}`;
        const targetEmitWithAck = vi.fn(async () => {
            await params.beforeResponse?.();
            const isStopped = (
                params.targetResponse
                && typeof params.targetResponse === "object"
                && !Array.isArray(params.targetResponse)
                && (params.targetResponse as { status?: unknown }).status === "stopped"
            );
            return {
                v: 1,
                result: params.targetResponse,
                ...(isStopped
                    ? { acknowledgement: { kind: "session.stop", status: "stopped" } }
                    : {}),
            };
        });
        const target = createFakeSocket({
            id: "target-socket",
            data: { clientType: "machine-scoped", machineId: seeded.machineId },
            timeout: vi.fn(() => ({ emitWithAck: targetEmitWithAck })),
        });
        const caller = createFakeSocket({ id: "caller-socket" });
        const callback = vi.fn();
        const allRpcListeners = new Map<string, Map<string, Socket>>([
            [seeded.owner.id, new Map([[method, target as unknown as Socket]])],
        ]);

        rpcHandler(
            seeded.owner.id,
            caller as unknown as Socket,
            new Map(),
            allRpcListeners,
            {
                io: {} as Server,
                redisRegistry: { enabled: false },
                sessionPublisherPresence: seeded.presence,
            },
        );
        await triggerSocketHandler(caller, SOCKET_RPC_EVENTS.CALL, {
            method,
            params: "opaque-encrypted-stop-request",
            authorization: {
                kind: "session.write",
                sessionId: seeded.session.id,
                ...(params.expectedPublisherGeneration !== undefined
                    ? { expectedPublisherGeneration: params.expectedPublisherGeneration }
                    : {}),
            },
        }, callback);
        return { ...seeded, callback, targetEmitWithAck };
    }

    it("marks the exact session inactive only after the daemon proves it stopped", async () => {
        const result = await callStop({ targetResponse: { status: "stopped" } });

        expect(result.targetEmitWithAck).toHaveBeenCalledOnce();
        expect(result.targetEmitWithAck).toHaveBeenCalledWith(
            SOCKET_RPC_EVENTS.REQUEST,
            {
                method: `${result.machineId}:${RPC_METHODS.STOP_SESSION}`,
                params: "opaque-encrypted-stop-request",
                authorization: {
                    kind: "session.write",
                    sessionId: result.session.id,
                },
                transportResponseEnvelopeVersion: 1,
            },
        );
        expect(result.callback).toHaveBeenCalledWith({
            ok: true,
            result: { status: "stopped" },
        });
        await expect(db.session.findUniqueOrThrow({
            where: { id: result.session.id },
            select: { active: true },
        })).resolves.toEqual({ active: false });
    });

    it("keeps the session active when physical termination is only requested", async () => {
        const result = await callStop({ targetResponse: { status: "requested" } });

        expect(result.callback).toHaveBeenCalledWith({
            ok: true,
            result: { status: "requested" },
        });
        await expect(db.session.findUniqueOrThrow({
            where: { id: result.session.id },
            select: { active: true },
        })).resolves.toEqual({ active: true });
    });

    it("does not close a successor publisher that registers while stop is in flight", async () => {
        let successorFence: Date | null = null;
        let seededPresence: ReturnType<typeof createSessionPublisherPresence> | null = null;
        let successorBinding: Readonly<{ accountId: string; machineId: string; sessionId: string }> | null = null;
        const seeded = await seed();
        seededPresence = seeded.presence;
        successorBinding = {
            accountId: seeded.owner.id,
            machineId: seeded.machineId,
            sessionId: seeded.session.id,
        };
        const method = `${seeded.machineId}:${RPC_METHODS.STOP_SESSION}`;
        const target = createFakeSocket({
            id: "target-socket",
            data: { clientType: "machine-scoped", machineId: seeded.machineId },
            timeout: vi.fn(() => ({
                emitWithAck: async () => {
                    const successor = await seededPresence!.registerPublisher({
                        socket: {},
                        binding: successorBinding!,
                        completeActivitySnapshot: { state: "active", activeCount: 1 },
                    });
                    if (successor.status !== "registered") throw new Error("expected successor registration");
                    successorFence = successor.committedFence;
                    return {
                        v: 1,
                        result: { status: "stopped" },
                        acknowledgement: { kind: "session.stop", status: "stopped" },
                    };
                },
            })),
        });
        const caller = createFakeSocket({ id: "caller-socket" });
        const callback = vi.fn();

        rpcHandler(
            seeded.owner.id,
            caller as unknown as Socket,
            new Map(),
            new Map([[seeded.owner.id, new Map([[method, target as unknown as Socket]])]]),
            {
                io: {} as Server,
                redisRegistry: { enabled: false },
                sessionPublisherPresence: seeded.presence,
            },
        );
        await triggerSocketHandler(caller, SOCKET_RPC_EVENTS.CALL, {
            method,
            params: "opaque-encrypted-stop-request",
            authorization: {
                kind: "session.write",
                sessionId: seeded.session.id,
            },
        }, callback);

        expect(callback).toHaveBeenCalledWith({
            ok: false,
            error: "Session resumed while stop was in progress",
        });
        const stored = await db.session.findUniqueOrThrow({
            where: { id: seeded.session.id },
            select: { active: true, lastActiveAt: true },
        });
        expect(stored.active).toBe(true);
        expect(stored.lastActiveAt).toEqual(successorFence);
    });

    it("forwards explicit stop-session to the owning daemon for an already-archived inactive session without mutating the archived row", async () => {
        const seeded = await seed();
        const archivedAt = new Date(Date.now() - 1_000);
        await db.session.update({
            where: { id: seeded.session.id },
            data: {
                active: false,
                archivedAt,
                publisherGeneration: 2n,
                publisherGenerationLastActiveAt: null,
            },
        });
        const before = await db.session.findUniqueOrThrow({
            where: { id: seeded.session.id },
            select: {
                active: true,
                archivedAt: true,
                publisherGeneration: true,
                publisherGenerationLastActiveAt: true,
                seq: true,
            },
        });

        const method = `${seeded.machineId}:${RPC_METHODS.STOP_SESSION}`;
        const targetEmitWithAck = vi.fn()
            .mockResolvedValueOnce({
                v: 1,
                result: { status: "stopped" },
                acknowledgement: { kind: "session.stop", status: "stopped" },
            })
            .mockResolvedValueOnce({
                v: 1,
                result: { status: "not_found" },
            });
        const target = createFakeSocket({
            id: "target-socket",
            data: { clientType: "machine-scoped", machineId: seeded.machineId },
            timeout: vi.fn(() => ({ emitWithAck: targetEmitWithAck })),
        });
        const caller = createFakeSocket({ id: "caller-socket" });
        const firstCallback = vi.fn();
        const retryCallback = vi.fn();

        rpcHandler(
            seeded.owner.id,
            caller as unknown as Socket,
            new Map(),
            new Map([[seeded.owner.id, new Map([[method, target as unknown as Socket]])]]),
            {
                io: {} as Server,
                redisRegistry: { enabled: false },
                sessionPublisherPresence: seeded.presence,
            },
        );

        await triggerSocketHandler(caller, SOCKET_RPC_EVENTS.CALL, {
            method,
            params: "opaque-encrypted-stop-request",
            authorization: {
                kind: "session.write",
                sessionId: seeded.session.id,
            },
        }, firstCallback);

        expect(targetEmitWithAck).toHaveBeenCalledTimes(1);
        expect(firstCallback).toHaveBeenCalledWith({
            ok: true,
            result: { status: "stopped" },
        });

        await triggerSocketHandler(caller, SOCKET_RPC_EVENTS.CALL, {
            method,
            params: "opaque-encrypted-stop-request",
            authorization: {
                kind: "session.write",
                sessionId: seeded.session.id,
            },
        }, retryCallback);

        expect(targetEmitWithAck).toHaveBeenCalledTimes(2);
        expect(retryCallback).toHaveBeenCalledWith({
            ok: true,
            result: { status: "not_found" },
        });

        const after = await db.session.findUniqueOrThrow({
            where: { id: seeded.session.id },
            select: {
                active: true,
                archivedAt: true,
                publisherGeneration: true,
                publisherGenerationLastActiveAt: true,
                seq: true,
            },
        });
        expect(after).toEqual(before);
    });

    it("forwards fenced stop RPC when publisherGeneration matches even after relay deactivation", async () => {
        const result = await callStop({
            methodName: RPC_METHODS.STOP_SESSION_FENCED,
            expectedPublisherGeneration: 1,
            targetResponse: { status: "stopped" },
            beforeCall: async (seeded) => {
                await db.session.update({
                    where: { id: seeded.session.id },
                    data: { active: false, publisherGenerationLastActiveAt: null },
                });
            },
        });

        expect(result.targetEmitWithAck).toHaveBeenCalledOnce();
        expect(result.targetEmitWithAck).toHaveBeenCalledWith(
            SOCKET_RPC_EVENTS.REQUEST,
            {
                method: `${result.machineId}:${RPC_METHODS.STOP_SESSION_FENCED}`,
                params: "opaque-encrypted-stop-request",
                authorization: {
                    kind: "session.write",
                    sessionId: result.session.id,
                    expectedPublisherGeneration: 1,
                },
                transportResponseEnvelopeVersion: 1,
            },
        );
        expect(result.callback).toHaveBeenCalledWith({
            ok: true,
            result: { status: "stopped" },
        });
    });

    it("rejects fenced stop RPC before forwarding when publisherGeneration has advanced", async () => {
        const result = await callStop({
            methodName: RPC_METHODS.STOP_SESSION_FENCED,
            expectedPublisherGeneration: 1,
            targetResponse: { status: "stopped" },
            beforeCall: async (seeded) => {
                const successor = await seeded.presence.registerPublisher({
                    socket: {},
                    binding: {
                        accountId: seeded.owner.id,
                        machineId: seeded.machineId,
                        sessionId: seeded.session.id,
                    },
                    completeActivitySnapshot: { state: "active", activeCount: 1 },
                });
                if (successor.status !== "registered") throw new Error("expected successor registration");
            },
        });

        expect(result.targetEmitWithAck).not.toHaveBeenCalled();
        expect(result.callback).toHaveBeenCalledWith({
            ok: false,
            error: RPC_ERROR_MESSAGES.SESSION_STOP_PRECONDITION_FAILED,
            errorCode: RPC_ERROR_CODES.SESSION_STOP_PRECONDITION_FAILED,
        });
    });

    it("rejects fenced stop RPC without expectedPublisherGeneration before forwarding", async () => {
        const result = await callStop({
            methodName: RPC_METHODS.STOP_SESSION_FENCED,
            targetResponse: { status: "stopped" },
        });

        expect(result.targetEmitWithAck).not.toHaveBeenCalled();
        expect(result.callback).toHaveBeenCalledWith({
            ok: false,
            error: "Invalid parameters: sessionId and expectedPublisherGeneration are required",
        });
    });
});
