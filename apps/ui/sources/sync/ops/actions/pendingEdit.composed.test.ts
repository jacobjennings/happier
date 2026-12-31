import 'fake-indexeddb/auto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createSessionFixture } from '@/dev/testkit';
import { createPlainSessionByIdResponseFixture } from '@/dev/testkit/fixtures/sessionFixtures';
import { createHomeGovernanceHarness, installHomeGovernanceBoundaries } from '@/dev/testkit/harness/homeGovernanceHarness';
import { loadSyncSingletonForTests } from '@/dev/testkit/harness/syncSingletonLoader';
import { standardCleanup } from '@/dev/testkit/cleanup/standardCleanup';

vi.mock('react-native', async () => (await import('@/dev/testkit/mocks/reactNative')).createReactNativeWebMock());
const homes = createHomeGovernanceHarness();
installHomeGovernanceBoundaries(homes);
await loadSyncSingletonForTests();
const { storage } = await import('@/sync/domains/state/storage');
const { createDefaultActionExecutor } = await import('./defaultActionExecutor');

afterEach(async () => { await standardCleanup(); await homes.reset(); });

describe('Pending content edit Action composition', () => {
    it('publishes the Home-acknowledged edit and refuses an unloaded local id', async () => {
        const accountId = 'pending-owner';
        const serverId = await homes.addHome({ name: 'Pending Home', serverUrl: 'https://pending-edit.test', accountId });
        const scope = { serverId, accountId };
        storage.getState().activateProfileScope(scope);
        await storage.getState().activateSettingsScope(scope);
        storage.getState().activateSessionLocalStateScope(scope);
        const session = createSessionFixture({
            id: 'pending-edit-session', serverId, encryptionMode: 'plain',
            metadata: { path: '/repo', host: 'machine', machineId: 'pending-machine', flavor: 'claude' },
        });
        storage.setState({ sessions: { [session.id]: session } });
        homes.answer(serverId, `GET /v2/sessions/${session.id}`, { body: createPlainSessionByIdResponseFixture(session) });
        storage.getState().upsertPendingMessage(session.id, {
            id: 'queued-input', localId: 'queued-input', text: 'Before',
            source: 'server_pending', deliveryStatus: 'accepted', pendingOutboxScope: scope,
            createdAt: 1, updatedAt: 1, rawRecord: {
                role: 'user', content: { type: 'text', text: 'Before' },
                meta: { happier: { kind: 'attachments.v1', payload: { attachments: [{
                    name: 'prior.txt', path: '/repo/prior.txt', sizeBytes: 8,
                }] } } },
            },
        });
        const writes: unknown[] = [];
        homes.answer(serverId, `PATCH /v2/sessions/${session.id}/pending/queued-input`, { select: body => {
            writes.push(body);
            return { body: { ok: true, localId: 'queued-input' } };
        } });
        const executor = createDefaultActionExecutor();
        const context = { surface: 'ui' as const, authority: 'present_user' as const, serverId };
        const input = { sessionId: session.id, localId: 'queued-input', text: 'After', structuredInput: { v: 1 } };
        expect(await executor.execute('session.pending.edit', { ...input, localId: 'unloaded' }, context))
            .toMatchObject({ ok: false, errorCode: 'pending_message_not_loaded' });
        expect(writes).toHaveLength(0);
        expect(await executor.execute('session.pending.edit', input, context)).toEqual({
            ok: true, result: { status: 'accepted', localId: 'queued-input', structuredInput: { v: 1 }, settlement: 'complete' },
        });
        expect(writes).toEqual([expect.objectContaining({
            content: { t: 'plain', v: expect.objectContaining({ content: { type: 'text', text: 'After' }, meta: {} }) },
        })]);
        expect(storage.getState().sessionPending[session.id]?.messages?.[0]?.text).toBe('After');

        const edited = storage.getState().sessionPending[session.id]?.messages?.[0];
        if (!edited?.rawRecord) throw new Error('Expected the acknowledged Pending projection');
        const admitted = {
            v: 1,
            composerAttachments: [{
                v: 1, instanceId: 'issue-42', attachment: { pluginId: 'acme.issues', localId: 'issue' },
                key: '42', value: { issueId: 42 }, presentation: { label: 'Issue #42', typeLabel: 'Issue' },
                content: { kind: 'sessionMedia', mediaId: 'media-42' },
            }],
        };
        const metadata = {
            happierStructuredInputV1: admitted,
            happier: { kind: 'session_media.v1', payload: { media: [{
                id: 'media-42', role: 'input', category: 'attachment', mediaKind: 'image', mimeType: 'image/png',
                name: 'issue.png', path: '.happier/uploads/issue.png', sizeBytes: 42, sha256: 'a'.repeat(64),
                origin: { source: 'user-upload' },
            }] } },
        };
        storage.getState().upsertPendingMessage(session.id, {
            ...edited, rawRecord: undefined, pendingDecryptFailure: { kind: 'decrypt_failed' },
        });
        expect(await executor.execute('session.pending.edit', input, context))
            .toMatchObject({ ok: false, errorCode: 'composer_attachment_admission_failed' });
        expect(writes).toHaveLength(1);

        const { content: _content, ...retainedAttachment } = admitted.composerAttachments[0]!;
        storage.getState().upsertPendingMessage(session.id, { ...edited, rawRecord: { ...edited.rawRecord, meta: metadata } });
        expect(await executor.execute('session.pending.edit', {
            ...input, text: 'Keep the image', structuredInput: { v: 1, composerAttachments: [retainedAttachment] },
        }, context)).toMatchObject({
            ok: true, result: { status: 'accepted', localId: input.localId, structuredInput: admitted, settlement: 'complete' },
        });
        expect(writes).toHaveLength(2);
        expect(writes[1]).toMatchObject({ content: { t: 'plain', v: {
            content: { type: 'text', text: 'Keep the image' }, meta: metadata,
        } } });

        const replacementLocalId = 'queued-input-without-media';
        homes.answer(serverId, `PATCH /v2/sessions/${session.id}/pending/queued-input`, { select: body => {
            writes.push(body);
            return { body: { ok: true, localId: replacementLocalId } };
        } });
        expect(await executor.execute('session.pending.edit', { ...input, replacementLocalId }, context)).toMatchObject({
            ok: true, result: { status: 'accepted', localId: replacementLocalId, structuredInput: { v: 1 }, settlement: 'complete' },
        });
        expect(writes).toHaveLength(3);
        expect(writes[2]).toEqual(expect.objectContaining({
            replacementLocalId,
            content: { t: 'plain', v: expect.objectContaining({ content: { type: 'text', text: 'After' }, meta: {} }) },
        }));
    });
});
