import { beforeEach, describe, expect, it, vi } from 'vitest';

import { createInTxHarness } from '@/app/api/testkit/txHarness';
import { computeSessionTranscriptSnapshot } from '@/app/session/sessionTranscriptSnapshot';

const emitUpdate = vi.fn();
const buildDeleteSessionUpdate = vi.fn((_sid: string, updSeq: number, updId: string) => ({
    id: updId,
    seq: updSeq,
    body: { t: 'delete-session', sid: _sid },
}));

vi.mock('@/app/events/eventRouter', () => ({
    eventRouter: { emitUpdate },
    buildDeleteSessionUpdate,
}));

const randomKeyNaked = vi.fn()
    .mockReturnValueOnce('upd-owner')
    .mockReturnValueOnce('upd-u2');
vi.mock('@/utils/keys/randomKeyNaked', () => ({ randomKeyNaked }));

const markAccountChanged = vi.fn(async (_tx: any, params: any) => {
    if (params.accountId === 'owner') return 301;
    if (params.accountId === 'u2') return 302;
    return 999;
});
vi.mock('@/app/changes/markAccountChanged', () => ({ markAccountChanged }));
const tombstoneSessionDraftForLifecycleInTx = vi.fn(async () => true);
vi.mock('@/app/account/sessionDrafts/sessionDraftService', () => ({ tombstoneSessionDraftForLifecycleInTx }));

vi.mock('@/utils/logging/log', () => ({ log: vi.fn() }));

const findFirst = vi.fn();
const findMessages = vi.fn();
const deleteSession = vi.fn(async () => ({ count: 1 }));
const deleteMessages = vi.fn(async () => ({ count: 2 }));
const deleteReports = vi.fn(async () => ({ count: 1 }));
const deleteAccessKeys = vi.fn(async () => ({ count: 1 }));

vi.mock('@/storage/inTx', () => {
        const { inTx, afterTx } = createInTxHarness(() => ({
            session: {
                findFirst,
                deleteMany: deleteSession,
            },
            sessionMessage: {
                findMany: findMessages,
                deleteMany: deleteMessages,
            },
            usageReport: { deleteMany: deleteReports },
            accessKey: { deleteMany: deleteAccessKeys },
        }));

    return { afterTx, inTx };
});

describe('deleteOwnedSession', () => {
    beforeEach(() => {
        vi.clearAllMocks();
    });

    it('deletes a session by id for system-initiated retention and emits owner + share updates', async () => {
        const { log } = await import('@/utils/logging/log');
        findFirst.mockResolvedValueOnce({
            id: 's1',
            accountId: 'owner',
            shares: [{ sharedWithUserId: 'u2' }],
        });

        const { deleteOwnedSession } = await import('./deleteOwnedSession');
        const ok = await deleteOwnedSession({ sessionId: 's1', reason: 'retention_policy' });

        expect(ok).toBe(true);
        expect(findFirst).toHaveBeenCalledWith(expect.objectContaining({
            where: { id: 's1' },
        }));
        expect(markAccountChanged).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ accountId: 'owner', kind: 'session', entityId: 's1' }));
        expect(markAccountChanged).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ accountId: 'u2', kind: 'session', entityId: 's1' }));
        expect(tombstoneSessionDraftForLifecycleInTx).toHaveBeenCalledWith(expect.anything(), { accountId: 'owner', sessionId: 's1' });
        expect(tombstoneSessionDraftForLifecycleInTx).toHaveBeenCalledWith(expect.anything(), { accountId: 'u2', sessionId: 's1' });
        expect(deleteMessages).toHaveBeenCalledWith({ where: { sessionId: 's1' } });
        expect(deleteReports).toHaveBeenCalledWith({ where: { sessionId: 's1' } });
        expect(deleteAccessKeys).toHaveBeenCalledWith({ where: { sessionId: 's1' } });
        expect(deleteSession).toHaveBeenCalledWith({ where: { id: 's1' } });
        expect(log).toHaveBeenCalledWith(
            expect.objectContaining({
                module: 'session-delete',
                sessionId: 's1',
                deletedMessages: 2,
                deletedReports: 1,
                deletedAccessKeys: 1,
            }),
            'Session deleted successfully',
        );
        expect(emitUpdate).toHaveBeenCalledTimes(2);
    });

    it('returns false when an explicit ownerAccountId does not match', async () => {
        findFirst.mockResolvedValueOnce(null);

        const { deleteOwnedSession } = await import('./deleteOwnedSession');
        const ok = await deleteOwnedSession({
            sessionId: 's1',
            ownerAccountId: 'owner',
            reason: 'user_request',
        });

        expect(ok).toBe(false);
        expect(deleteSession).not.toHaveBeenCalled();
    });

    it('merges a sessionWhereGuard into the transactional lookup for retention safety', async () => {
        findFirst.mockResolvedValueOnce(null);

        const { deleteOwnedSession } = await import('./deleteOwnedSession');
        const params: Parameters<typeof deleteOwnedSession>[0] & {
            sessionWhereGuard: {
                updatedAt: { lt: Date };
                lastActiveAt: { lt: Date };
            };
        } = {
            sessionId: 's1',
            reason: 'retention_policy',
            sessionWhereGuard: {
                updatedAt: { lt: new Date('2025-01-01T00:00:00.000Z') },
                lastActiveAt: { lt: new Date('2025-01-01T00:00:00.000Z') },
            },
        };

        const ok = await deleteOwnedSession(params);

        expect(ok).toBe(false);
        expect(findFirst).toHaveBeenCalledWith(expect.objectContaining({
            where: {
                id: 's1',
                updatedAt: { lt: new Date('2025-01-01T00:00:00.000Z') },
                lastActiveAt: { lt: new Date('2025-01-01T00:00:00.000Z') },
            },
        }));
    });

    it('returns false when the final guarded delete no longer matches and does not emit updates', async () => {
        const { log } = await import('@/utils/logging/log');
        findFirst.mockResolvedValueOnce({
            id: 's1',
            accountId: 'owner',
            shares: [{ sharedWithUserId: 'u2' }],
        });
        deleteSession.mockResolvedValueOnce({ count: 0 });

        const { deleteOwnedSession } = await import('./deleteOwnedSession');
        const ok = await deleteOwnedSession({
            sessionId: 's1',
            reason: 'retention_policy',
            sessionWhereGuard: {
                updatedAt: { lt: new Date('2025-01-01T00:00:00.000Z') },
                lastActiveAt: { lt: new Date('2025-01-01T00:00:00.000Z') },
            },
        });

        expect(ok).toBe(false);
        expect(deleteSession).toHaveBeenCalledWith({
            where: {
                AND: [
                    { id: 's1' },
                    {
                        updatedAt: { lt: new Date('2025-01-01T00:00:00.000Z') },
                        lastActiveAt: { lt: new Date('2025-01-01T00:00:00.000Z') },
                    },
                ],
            },
        });
        expect(log).not.toHaveBeenCalledWith(
            expect.objectContaining({ module: 'session-delete', sessionId: 's1' }),
            'Session deleted successfully',
        );
        expect(emitUpdate).not.toHaveBeenCalled();
    });

    it('distinguishes precondition_failed from not_found when an owned session no longer matches the guard', async () => {
        findFirst
            .mockResolvedValueOnce(null)
            .mockResolvedValueOnce({ id: 's1' });

        const { deleteOwnedSessionWithResult } = await import('./deleteOwnedSession');
        const result = await deleteOwnedSessionWithResult({
            sessionId: 's1',
            ownerAccountId: 'owner',
            reason: 'retention_policy',
            sessionWhereGuard: { active: false, seq: 2 },
        });

        expect(result).toBe('precondition_failed');
        expect(deleteSession).not.toHaveBeenCalled();
        expect(emitUpdate).not.toHaveBeenCalled();
    });

    it('returns not_found when the session does not exist or is not owned even with a guard', async () => {
        findFirst
            .mockResolvedValueOnce(null)
            .mockResolvedValueOnce(null);

        const { deleteOwnedSessionWithResult } = await import('./deleteOwnedSession');
        const result = await deleteOwnedSessionWithResult({
            sessionId: 's1',
            ownerAccountId: 'other-user',
            reason: 'retention_policy',
            sessionWhereGuard: { active: false, seq: 2 },
        });

        expect(result).toBe('not_found');
        expect(deleteSession).not.toHaveBeenCalled();
    });

    it('returns precondition_failed when the owned session is observed active in memory', async () => {
        findFirst.mockResolvedValueOnce({
            id: 's1',
            accountId: 'owner',
            shares: [],
        });

        const { deleteOwnedSessionWithResult } = await import('./deleteOwnedSession');
        const result = await deleteOwnedSessionWithResult({
            sessionId: 's1',
            ownerAccountId: 'owner',
            reason: 'retention_policy',
            sessionWhereGuard: { active: false, seq: 2 },
            isObservedActive: () => true,
        });

        expect(result).toBe('precondition_failed');
        expect(markAccountChanged).not.toHaveBeenCalled();
        expect(deleteSession).not.toHaveBeenCalled();
        expect(emitUpdate).not.toHaveBeenCalled();
    });

    it('returns precondition_failed when the guarded deleteMany loses the race', async () => {
        findFirst.mockResolvedValueOnce({
            id: 's1',
            accountId: 'owner',
            shares: [],
        });
        deleteSession.mockResolvedValueOnce({ count: 0 });

        const { deleteOwnedSessionWithResult } = await import('./deleteOwnedSession');
        const result = await deleteOwnedSessionWithResult({
            sessionId: 's1',
            ownerAccountId: 'owner',
            reason: 'retention_policy',
            sessionWhereGuard: { active: false, seq: 2 },
        });

        expect(result).toBe('precondition_failed');
        expect(emitUpdate).not.toHaveBeenCalled();
    });

    it('returns precondition_failed without writes when the expected transcript snapshot differs at the same timestamp', async () => {
        const sameTimestamp = new Date('2026-12-25T12:00:00.000Z');
        const initialSnapshot = computeSessionTranscriptSnapshot('s1', [
            { id: 'm1', seq: 1, updatedAt: sameTimestamp, rowRevision: 0n },
        ]);
        findFirst.mockResolvedValueOnce({
            id: 's1',
            accountId: 'owner',
            shares: [],
        });
        findMessages.mockResolvedValueOnce([
            { id: 'm1', seq: 1, updatedAt: sameTimestamp, rowRevision: 1n },
        ]);

        const { deleteOwnedSessionWithResult } = await import('./deleteOwnedSession');
        const result = await deleteOwnedSessionWithResult({
            sessionId: 's1',
            ownerAccountId: 'owner',
            reason: 'retention_policy',
            sessionWhereGuard: { active: false, seq: 1 },
            expectedTranscriptSnapshot: initialSnapshot.transcriptSnapshot,
        });

        expect(result).toBe('precondition_failed');
        expect(markAccountChanged).not.toHaveBeenCalled();
        expect(deleteMessages).not.toHaveBeenCalled();
        expect(deleteSession).not.toHaveBeenCalled();
        expect(emitUpdate).not.toHaveBeenCalled();
    });

    it('returns precondition_failed and suppresses updates when a late transcript revision races deleteSessionTree', async () => {
        const sameTimestamp = new Date('2026-12-25T12:00:00.000Z');
        const initialRows = [{ id: 'm1', seq: 1, updatedAt: sameTimestamp, rowRevision: 0n }];
        const initialSnapshot = computeSessionTranscriptSnapshot('s1', initialRows);
        findFirst.mockResolvedValueOnce({
            id: 's1',
            accountId: 'owner',
            shares: [],
        });
        findMessages
            .mockResolvedValueOnce(initialRows)
            .mockResolvedValueOnce([{ id: 'm1', seq: 1, updatedAt: sameTimestamp, rowRevision: 1n }]);

        const { deleteOwnedSessionWithResult } = await import('./deleteOwnedSession');
        const result = await deleteOwnedSessionWithResult({
            sessionId: 's1',
            ownerAccountId: 'owner',
            reason: 'retention_policy',
            sessionWhereGuard: { active: false, seq: 1 },
            expectedTranscriptSnapshot: initialSnapshot.transcriptSnapshot,
        });

        expect(result).toBe('precondition_failed');
        expect(deleteMessages).not.toHaveBeenCalled();
        expect(deleteSession).not.toHaveBeenCalled();
        expect(emitUpdate).not.toHaveBeenCalled();
    });

    it('deletes with rowRevision and empty-messages guards when the expected transcript snapshot matches', async () => {
        const sameTimestamp = new Date('2026-12-25T12:00:00.000Z');
        const rows = [
            { id: 'm1', seq: 1, updatedAt: sameTimestamp, rowRevision: 1n },
            { id: 'm2', seq: 2, updatedAt: sameTimestamp, rowRevision: 3n },
        ];
        const snapshot = computeSessionTranscriptSnapshot('s1', rows);
        findFirst.mockResolvedValueOnce({
            id: 's1',
            accountId: 'owner',
            shares: [],
        });
        findMessages
            .mockResolvedValueOnce(rows)
            .mockResolvedValueOnce(rows);
        deleteMessages.mockResolvedValueOnce({ count: 2 });

        const { deleteOwnedSessionWithResult } = await import('./deleteOwnedSession');
        const result = await deleteOwnedSessionWithResult({
            sessionId: 's1',
            ownerAccountId: 'owner',
            reason: 'retention_policy',
            sessionWhereGuard: { active: false, seq: 2 },
            sessionMessageDeleteGuard: { seq: { lte: 2 }, updatedAt: { lte: sameTimestamp } },
            expectedTranscriptSnapshot: snapshot.transcriptSnapshot,
        });

        expect(result).toBe('deleted');
        expect(deleteMessages).toHaveBeenCalledWith({
            where: {
                seq: { lte: 2 },
                updatedAt: { lte: sameTimestamp },
                rowRevision: { lte: 3n },
                sessionId: 's1',
            },
        });
        expect(deleteSession).toHaveBeenCalledWith({
            where: {
                AND: [
                    { id: 's1' },
                    { accountId: 'owner', active: false, seq: 2 },
                    { messages: { none: {} } },
                ],
            },
        });
        expect(emitUpdate).toHaveBeenCalledTimes(1);
    });
});
