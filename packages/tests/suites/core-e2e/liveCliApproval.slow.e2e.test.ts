import { spawn } from 'node:child_process';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { z } from 'zod';

import { upsertEncryptedAccountSettingsV2 } from '../../src/testkit/accountSettings';
import { decodeEncryptedArtifactJsonBase64ForCliAccessKey, fetchArtifactViaApi } from '../../src/testkit/artifactApi';
import { createTestAuth } from '../../src/testkit/auth';
import { accountScopedCryptoMaterialFromCliAccessKey, readCliAccessKey } from '../../src/testkit/cliAccessKey';
import { seedCliAuthForTestAccount } from '../../src/testkit/cliAuth';
import { resolveCliTestLaunchSpec } from '../../src/testkit/process/cliLaunchSpec';
import { startServerLight } from '../../src/testkit/process/serverLight';
import { createRunDirs } from '../../src/testkit/runDir';
import { waitFor } from '../../src/testkit/timing';

const run = createRunDirs({ runLabel: 'live-cli-approval' });

it('delivers approval to one live CLI and refuses an approval after its origin exits', async () => {
    const testDir = run.testDir('account-action');
    const server = await startServerLight({ testDir, dbProvider: 'sqlite' });
    const children = new Set<ReturnType<typeof spawn>>();
    try {
        const auth = await createTestAuth(server.baseUrl);
        const cliHome = join(testDir, 'cli-home');
        const decidingCliHome = join(testDir, 'deciding-cli-home');
        await seedCliAuthForTestAccount({ cliHome, serverUrl: server.baseUrl, auth, mode: 'dataKey' });
        await seedCliAuthForTestAccount({ cliHome: decidingCliHome, serverUrl: server.baseUrl, auth, mode: 'dataKey' });
        const cliAccessKey = await readCliAccessKey(cliHome);
        if (!cliAccessKey) throw new Error('Missing fixture CLI credentials');
        await upsertEncryptedAccountSettingsV2({
            baseUrl: server.baseUrl, token: auth.token, material: accountScopedCryptoMaterialFromCliAccessKey(cliAccessKey),
            settings: { actionsSettingsV1: { v: 1, actions: {
                'secrets.create': { approvalRequiredSurfaces: ['cli'] },
            } } },
        });
        const env = { ...process.env, CI: '1', HAPPIER_HOME_DIR: cliHome,
            HAPPIER_SERVER_URL: server.baseUrl, HAPPIER_CLI_PRESENT_USER: 'allowed' };
        const launch = await resolveCliTestLaunchSpec({ testDir, env }, {
            snapshotDir: join(testDir, 'cli-source'), preferSourceEntrypoint: true,
        });
        function invoke(args: string[], homeDir: string, stdin?: string, terminalPolicy: 'allowed' | 'disallowed' = 'allowed') {
            const child = spawn(launch.command, [...launch.args, ...args, '--json'], {
                cwd: launch.cwd,
                env: { ...env, ...launch.env, HAPPIER_HOME_DIR: homeDir, HAPPIER_CLI_PRESENT_USER: terminalPolicy },
                stdio: 'pipe',
            });
            children.add(child);
            let stdout = '';
            let stderr = '';
            child.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk; });
            child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
            child.stdin.end(stdin);
            const done = new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve, reject) => {
                child.once('error', reject);
                child.once('close', code => {
                    children.delete(child);
                    resolve({ code, stdout, stderr });
                });
            });
            return { child, done };
        }
        async function read(action: string, input: unknown, terminalPolicy?: 'disallowed') {
            const result = await invoke(['actions', 'invoke', action, '--input-json', JSON.stringify(input)],
                decidingCliHome, undefined, terminalPolicy).done;
            return z.object({ ok: z.boolean(), data: z.unknown().optional(), error: z.unknown().optional() })
                .parse(JSON.parse(result.stdout));
        }
        const privateValue = 'private-value-for-the-live-origin';
        const retiredValue = 'private-value-for-the-retired-origin';
        const live = invoke(['secrets', 'create', 'Live secret', '--kind', 'token'], cliHome, privateValue);
        const retired = invoke(['secrets', 'create', 'Retired secret', '--kind', 'token'], cliHome, retiredValue);
        const rows: string[] = [];
        await waitFor(async () => {
            const listed = await read('approval.request.list', { actionId: 'secrets.create', status: 'open' });
            const { items } = z.object({ items: z.array(z.object({ artifactId: z.string() })) }).parse(listed.data);
            rows.splice(0, rows.length, ...items.map(item => item.artifactId));
            return rows.length === 2;
        }, { timeoutMs: 60_000, context: 'both standalone CLI approvals' });
        const ids = new Map<string, string>();
        for (const artifactId of rows) {
            const artifact = await fetchArtifactViaApi({ baseUrl: server.baseUrl, token: auth.token, artifactId });
            const opened = decodeEncryptedArtifactJsonBase64ForCliAccessKey<{ body: string }>({
                encryptedJsonBase64: artifact.body, dataEncryptionKeyBase64: artifact.dataEncryptionKey, cliAccessKey,
            });
            if (typeof opened?.body !== 'string') throw new Error('Could not open the stored approval');
            expect(opened.body).not.toContain(privateValue);
            expect(opened.body).not.toContain(retiredValue);
            const request = z.object({
                approval: z.object({ flow: z.literal('blocking') }),
                actionArgs: z.object({ name: z.string() }),
            }).parse(JSON.parse(opened.body));
            ids.set(request.actionArgs.name, artifactId);
        }
        expect([...ids.keys()].sort()).toEqual(['Live secret', 'Retired secret']);

        const liveArtifactId = ids.get('Live secret');
        const liveDecision = { artifactId: liveArtifactId, decision: 'approve' };
        expect(await read('approval.request.decide', liveDecision, 'disallowed'))
            .toMatchObject({ ok: false, error: { code: 'present_user_required' } });
        expect((await read('approval.request.get', { artifactId: liveArtifactId })).data)
            .toMatchObject({ request: { status: 'open' } });
        expect(await read('approval.request.decide', liveDecision)).toMatchObject({ ok: true });
        const completed = await live.done;
        expect(JSON.parse(completed.stdout)).toMatchObject({ ok: true });
        expect(completed.code).toBe(0);
        expect((await read('approval.request.get', { artifactId: ids.get('Retired secret') })).data)
            .toMatchObject({ request: { status: 'open' } });

        retired.child.kill();
        await retired.done;
        const refusal = await read('approval.request.decide', { artifactId: ids.get('Retired secret'), decision: 'approve' });
        expect(refusal).toMatchObject({ ok: false, error: { code: 'approval_stale',
            details: { reason: 'live_invocation_unavailable' } } });
        const settled = await read('approval.request.get', { artifactId: ids.get('Retired secret') });
        expect(settled.data).toMatchObject({ request: { status: 'failed', execution: { effectAttempted: false } } });
        const amount = await read('secrets.list', {});
        expect(JSON.stringify(amount)).toContain('Live secret');
        expect(JSON.stringify(amount)).not.toContain('Retired secret');
    } finally {
        await Promise.all([...children].map(child => new Promise<void>(resolve => {
            child.once('close', () => resolve());
            child.kill();
        })));
        await server.stop();
    }
}, 240_000);
