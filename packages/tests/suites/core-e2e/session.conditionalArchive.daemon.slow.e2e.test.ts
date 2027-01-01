import { randomBytes } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, it } from 'vitest';

import { SessionStatusEnvelopeSchema } from '@happier-dev/protocol';

import { createTestAuth } from '../../src/testkit/auth';
import { seedCliAuthForServer } from '../../src/testkit/cliAuth';
import { daemonControlPostJson } from '../../src/testkit/daemon/controlServerClient';
import { withTestDaemon } from '../../src/testkit/daemon/daemon';
import { fakeClaudeFixturePath } from '../../src/testkit/fakeClaude';
import { fetchJson } from '../../src/testkit/http';
import { isProcessAlive } from '../../src/testkit/process/processTree';
import { startServerLight } from '../../src/testkit/process/serverLight';
import { createRunDirs } from '../../src/testkit/runDir';
import { fetchSessionV2 } from '../../src/testkit/sessions';
import { waitFor } from '../../src/testkit/timing';
import { runCliJson } from '../../src/testkit/uiE2e/cliJson';

const run = createRunDirs({ runLabel: 'core' });

it('retries conditional archive through the owning daemon while the archived session still has a live runner', async () => {
    const testDir = run.testDir('conditional-archive-owning-daemon');
    const server = await startServerLight({ testDir, dbProvider: 'sqlite' });
    try {
        const { baseUrl } = server;
        const auth = await createTestAuth(baseUrl);
        const secret = randomBytes(32);
        const daemonHome = join(testDir, 'daemon-home');
        const cliHome = join(testDir, 'caller-home');
        const workspace = join(testDir, 'workspace');
        await mkdir(workspace, { recursive: true });
        for (const cliHomeDir of [daemonHome, cliHome]) {
            await seedCliAuthForServer({ cliHome: cliHomeDir, serverUrl: baseUrl, token: auth.token, secret });
        }

        await withTestDaemon({
            testDir,
            happyHomeDir: daemonHome,
            env: {
                ...process.env,
                CI: '1',
                HAPPIER_VARIANT: 'dev',
                HAPPIER_SERVER_URL: baseUrl,
                HAPPIER_WEBAPP_URL: baseUrl,
                HAPPIER_DISABLE_CAFFEINATE: '1',
                HAPPIER_CLAUDE_PATH: fakeClaudeFixturePath(),
            },
            run: async (daemon) => {
                const target = { port: daemon.state.httpPort, controlToken: daemon.state.controlToken };
                const spawned = await daemonControlPostJson<{ success: boolean; sessionId?: string }>({
                    ...target,
                    path: '/spawn-session',
                    body: { agent: 'claude', directory: workspace, terminal: { mode: 'plain' } },
                });
                expect(spawned.status).toBe(200);
                expect(spawned.data.success).toBe(true);
                const { sessionId } = spawned.data;
                if (!sessionId) throw new Error('The owning daemon did not return a session ID');

                const readRow = () => fetchSessionV2(baseUrl, auth.token, sessionId);
                await waitFor(async () => (await readRow()).active, { timeoutMs: 60_000 });
                const list = await daemonControlPostJson<{ children: { happySessionId?: string; pid: number }[] }>({
                    ...target,
                    path: '/list',
                });
                const pid = list.data.children.find((entry) => entry.happySessionId === sessionId)?.pid;
                if (!pid) throw new Error('The owning daemon did not report the runner PID');
                expect(isProcessAlive(pid)).toBe(true);

                const cli = (label: string, args: string[]) => runCliJson({
                    testDir, cliHomeDir: cliHome, serverUrl: baseUrl, webappUrl: baseUrl,
                    env: process.env, label, args: ['session', ...args, '--json'],
                });
                const readStatus = async (label: string) => SessionStatusEnvelopeSchema.parse(
                    await cli(label, ['status', sessionId]),
                ).data.session;
                const active = await readStatus('before-archive');
                expect(active.active).toBe(true);
                const expectedSeq = active.seq;
                if (expectedSeq === undefined) throw new Error('Session status omitted the authoritative sequence');

                // Model a client losing the archive reply by committing only the relay phase.
                const committed = await fetchJson<{ archivedAt: number }>(`${baseUrl}/v2/sessions/${sessionId}/conditional-archive`, {
                    method: 'POST',
                    headers: { Authorization: `Bearer ${auth.token}`, 'Content-Type': 'application/json' },
                    body: JSON.stringify({ expectedSeq, allowActive: true }),
                });
                expect(committed.status).toBe(200);
                expect(committed.data).toMatchObject({ wasActive: true, alreadyArchived: false });
                const archived = await readStatus('archived-with-live-runner');
                expect(archived).toMatchObject({ active: false, archivedAt: committed.data.archivedAt, seq: expectedSeq });
                expect(isProcessAlive(pid)).toBe(true);

                for (const label of ['archive-retry', 'archive-retry-after-stop']) {
                    const retried = await cli(label, ['conditional-archive', sessionId, '--expected-seq', String(expectedSeq)]);
                    expect(retried).toMatchObject({
                        ok: true,
                        kind: 'session_conditional_archive',
                        data: { sessionId, archivedAt: committed.data.archivedAt, wasActive: false, alreadyArchived: true },
                    });
                    expect(isProcessAlive(pid)).toBe(false);
                }
                expect(await readStatus('after-retries')).toMatchObject({
                    active: false,
                    archivedAt: archived.archivedAt,
                    seq: archived.seq,
                    updatedAt: archived.updatedAt,
                });
            },
        });
    } finally {
        await server.stop();
    }
}, 240_000);
