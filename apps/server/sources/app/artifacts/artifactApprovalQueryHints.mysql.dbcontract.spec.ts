import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { CURRENT_ACCOUNT_STORED_CONTENT_PROTOCOL_VERSION } from '@happier-dev/protocol';
import { ARTIFACT_PLAIN_DATA_KEY_MARKER, decodePlainArtifactStoredContent, encodePlainArtifactStoredContent } from '@happier-dev/protocol/storage/artifactStoredContent';

import { artifactsRoutes } from '@/app/api/routes/artifacts/artifactsRoutes';
import { withAuthenticatedTestApp } from '@/app/api/testkit/sqliteFastify';
import { db, getDbProviderFromEnv, initDbMysql } from '@/storage/db';

describe.skipIf(getDbProviderFromEnv(process.env, 'postgres') !== 'mysql')('Artifact approval query hints (MySQL)', () => {
    let connected = false;
    beforeAll(async () => {
        const disposableUrl = process.env.HAPPIER_TEST_MYSQL_DATABASE_URL;
        if (!disposableUrl || process.env.DATABASE_URL !== disposableUrl) {
            throw new Error('Use the disposable MySQL DB-contract harness');
        }
        vi.stubEnv('HAPPIER_FEATURE_ENCRYPTION__PLAIN_ACCOUNT_ARTIFACTS_AT_REST', 'none');
        await initDbMysql();
        await db.$connect();
        connected = true;
    });
    afterAll(async () => {
        try {
            if (connected) await db.$disconnect();
        } finally {
            vi.unstubAllEnvs();
        }
    });

    it('classifies a retained approval by header version and selects it by state and Session', async () => {
        const owner = await db.account.create({ data: { encryptionMode: 'plain' } });
        // The final character counts once in MySQL but occupies two UTF-16 code units.
        const sessionId = `${randomUUID().padEnd(190, 's')}\u{1F642}`;
        const session = await db.session.create({ data: {
            id: sessionId, accountId: owner.id, tag: randomUUID(), metadata: '{}', encryptionMode: 'plain',
        } });
        const oversizedSessionId = `${session.id}x`;
        const kind = 'approval_request.v1';

        await withAuthenticatedTestApp(artifactsRoutes, async app => {
            const headers = {
                'x-test-user-id': owner.id,
                'x-happier-account-stored-content-protocol': String(CURRENT_ACCOUNT_STORED_CONTENT_PROTOCOL_VERSION),
            };
            const createApproval = async (approvalStatus: 'open' | 'executed', sessionId: string) => {
                const id = randomUUID();
                const response = await app.inject({ method: 'POST', url: '/v1/artifacts', headers, payload: {
                    id,
                    header: encodePlainArtifactStoredContent({ kind, approvalStatus, sessionId }),
                    body: encodePlainArtifactStoredContent({ receipt: true }),
                    dataEncryptionKey: ARTIFACT_PLAIN_DATA_KEY_MARKER,
                } });
                expect(response.statusCode, response.body).toBe(200);
                return id;
            };
            const listIds = async (filter: Record<string, string>) => {
                const query = new URLSearchParams({ kinds: JSON.stringify([kind]), ...filter });
                const response = await app.inject({ method: 'GET', url: `/v1/artifacts?${query}`, headers });
                expect(response.statusCode, response.body).toBe(200);
                return response.json().items.map((row: { id: string }) => row.id).sort();
            };

            const openId = await createApproval('open', session.id);
            const executedId = await createApproval('executed', session.id);
            const oversizedId = await createApproval('open', oversizedSessionId);
            const oversized = await app.inject({ method: 'GET', url: `/v1/artifacts/${oversizedId}`, headers });
            expect(oversized.statusCode, oversized.body).toBe(200);
            expect(decodePlainArtifactStoredContent(oversized.json().header)).toEqual({
                kind, approvalStatus: 'open', sessionId: oversizedSessionId,
            });
            expect(await db.artifact.findUniqueOrThrow({ where: { id: oversizedId } })).toMatchObject({
                approvalSessionId: null, approvalState: 'open',
            });

            // Model a retained header whose approval hints were never populated.
            const where = { id: openId };
            const retained = await db.artifact.update({ where, data: { approvalState: null, approvalSessionId: null } });
            const stateFilter = { approvalStates: JSON.stringify(['open']) };
            const sessionFilter = { approvalSessionIds: JSON.stringify([session.id]) };
            expect(await listIds({ ...stateFilter, ...sessionFilter })).toEqual([]);

            const classify = async (expectedHeaderVersion: number) => {
                const response = await app.inject({ method: 'POST', url: '/v1/artifacts/query-hints/batch', headers, payload: {
                    items: [{ artifactId: openId, kind: `v1:other:${kind}`, expectedHeaderVersion }],
                } });
                expect(response.statusCode, response.body).toBe(200);
                return response.json().items;
            };
            expect(await classify(retained.headerVersion - 1)).toEqual([
                { artifactId: openId, success: false, error: 'version-mismatch' },
            ]);
            expect(await db.artifact.findUniqueOrThrow({ where })).toEqual(retained);

            expect(await classify(retained.headerVersion)).toEqual([{ artifactId: openId, success: true }]);
            expect(await db.artifact.findUniqueOrThrow({ where })).toEqual({
                ...retained, approvalState: 'open', approvalSessionId: session.id,
            });
            expect(await listIds(stateFilter)).toEqual([openId, oversizedId].sort());
            expect(await listIds(sessionFilter)).toEqual([openId, executedId].sort());
            expect(await listIds({ ...stateFilter, ...sessionFilter })).toEqual([openId]);
            expect(await listIds({ approvalSessionIds: JSON.stringify([oversizedSessionId]) })).toEqual([]);
        });
    });
});
