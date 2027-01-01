import { describe, expect, it } from 'vitest';
import type { ServerFetch } from '@/sync/http/client';
import { executeApiTokenAction } from './apiTokenActionTransport';

describe('API-token Action transport', () => {
    it('refuses next-prompt mode with Send guidance before requesting the Home', async () => {
        const request: ServerFetch = async () => { throw new Error('Refused timing must not reach the Home'); };
        expect(await executeApiTokenAction({ request }, 'session.permission_mode.set', {
            sessionId: 'session-1', permissionMode: 'read_only', applyTiming: 'next_prompt',
        }, { surface: 'ui' })).toMatchObject({ ok: false, errorCode: 'invalid_parameters', error: expect.stringContaining('session.message.send') });
    });
    it('uses the canonical spawn public projection without adding a CORS authority header', async () => {
        let body: unknown;
        let ceiling: string | null = null;
        const request: ServerFetch = async (_path, init) => {
            body = JSON.parse(String(init?.body));
            ceiling = new Headers(init?.headers).get('x-happier-authority-ceiling');
            return new Response(JSON.stringify({ v: 1, actionId: 'session.spawn_new', execution: { ok: true, result: {
                type: 'success', disposition: 'created', sessionId: 'session-1',
                executionTarget: { serverId: 'home', machineId: 'machine' },
                organizationPlacement: { sectionId: 'section-1', tagIds: ['tag-1'] }, initialInput: { status: 'notRequested' },
            } } }));
        };
        const result = await executeApiTokenAction({ request }, 'session.spawn_new', {
            creationKey: '00000000-0000-4000-8000-000000000001',
            executionTarget: { serverId: 'home', machineId: 'machine' }, directory: { kind: 'managed' },
            organizationPlacement: { sectionId: 'section-1', tagIds: ['tag-1'] },
            agentTarget: { kind: 'agent', identity: { pluginId: 'happier.agent.codex', localId: 'codex' } },
        }, { surface: 'ui', authority: 'present_user' });
        expect(result).toEqual({ ok: true, result: {
            type: 'success', disposition: 'created', sessionId: 'session-1',
            executionTarget: { serverId: 'home', machineId: 'machine' },
            organizationPlacement: { sectionId: 'section-1', tagIds: ['tag-1'] }, initialInput: { status: 'notRequested' },
        } });
        expect(ceiling).toBeNull();
        expect(body).toMatchObject({ v: 1, target: { kind: 'machine', machineId: 'machine' }, input: {
            directory: { kind: 'managed' }, organizationPlacement: { sectionId: 'section-1', tagIds: ['tag-1'] },
        } });
        expect(body).not.toHaveProperty('input.organizationPlacement.folderId');
        expect(body).not.toHaveProperty('input.executionTarget');
        expect(body).not.toHaveProperty('authority');
    });
    it('refuses internal folderId placement in spawn input before requesting the Home', async () => {
        const request: ServerFetch = async () => { throw new Error('Internal placement must not reach the Home'); };
        const result = await executeApiTokenAction({ request }, 'session.spawn_new', {
            creationKey: '00000000-0000-4000-8000-000000000001',
            executionTarget: { serverId: 'home', machineId: 'machine' }, directory: { kind: 'managed' },
            organizationPlacement: { folderId: 'section-1', tagIds: ['tag-1'] },
            agentTarget: { kind: 'agent', identity: { pluginId: 'happier.agent.codex', localId: 'codex' } },
        }, { surface: 'ui', authority: 'present_user' });
        expect(result).toMatchObject({ ok: false, errorCode: 'invalid_parameters' });
    });
    it('refuses internal folderId placement in a spawn response', async () => {
        const request: ServerFetch = async () => new Response(JSON.stringify({ v: 1, actionId: 'session.spawn_new', execution: { ok: true, result: {
            type: 'success', disposition: 'created', sessionId: 'session-1',
            executionTarget: { serverId: 'home', machineId: 'machine' },
            organizationPlacement: { folderId: null, tagIds: [] }, initialInput: { status: 'notRequested' },
        } } }));
        const result = await executeApiTokenAction({ request }, 'session.spawn_new', {
            creationKey: '00000000-0000-4000-8000-000000000001',
            executionTarget: { serverId: 'home', machineId: 'machine' }, directory: { kind: 'managed' },
            organizationPlacement: { sectionId: null, tagIds: [] },
            agentTarget: { kind: 'agent', identity: { pluginId: 'happier.agent.codex', localId: 'codex' } },
        }, { surface: 'ui', authority: 'present_user' });
        expect(result).toMatchObject({ ok: false, errorCode: 'invalid_action_output' });
    });
    it('refuses an Action response for another Action', async () => {
        const request: ServerFetch = async () => new Response(JSON.stringify({ v: 1, actionId: 'session.message.send', execution: { ok: true, result: {} } }));
        const result = await executeApiTokenAction({ request }, 'action.options.resolve', { actionId: 'session.spawn_new', fieldPath: 'modelSelection' }, { surface: 'ui' });
        expect(result).toMatchObject({ ok: false, errorCode: 'invalid_action_output' });
    });
});
