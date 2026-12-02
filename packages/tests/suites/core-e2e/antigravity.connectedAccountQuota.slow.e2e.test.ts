import { createHash, randomBytes } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { expect, it } from 'vitest';

import { ANTIGRAVITY_OAUTH_PROFILE } from '@happier-dev/protocol/agents/antigravity/oauth-profile';
import { sealQualifiedConnectedAccountContentEnvelope } from '@happier-dev/protocol/connect/qualifiedConnectedAccountContentEnvelope';
import type { ConnectedServiceCredentialHealthV1 } from '@happier-dev/protocol/connect/connected-service-schemas';
import type { QualifiedConnectedAccountProfileV4 } from '@happier-dev/protocol/connect/qualified-connected-account-projections';

import { createTestAuth } from '../../src/testkit/auth';
import { seedCliAuthForTestAccount } from '../../src/testkit/cliAuth';
import { startTestDaemon, type StartedDaemon } from '../../src/testkit/daemon/daemon';
import { fetchJson } from '../../src/testkit/http';
import { repoRootDir } from '../../src/testkit/paths';
import { resolveCliTestLaunchSpec } from '../../src/testkit/process/cliLaunchSpec';
import { startServerLight } from '../../src/testkit/process/serverLight';
import { runLoggedCommand } from '../../src/testkit/process/spawnProcess';
import { createRunDirs } from '../../src/testkit/runDir';
import { waitFor } from '../../src/testkit/timing';
import { runCliJson } from '../../src/testkit/uiE2e/cliJson';

const run = createRunDirs({ runLabel: 'core' });
const service = { pluginId: 'happier.agent.antigravity', localId: 'antigravity-account' };
const ref = { service, accountId: 'default' };
const serviceKey = `${service.pluginId}/${service.localId}`;
const quotaEndpoint = 'https://daily-cloudcode-pa.googleapis.com/v1internal:retrieveUserQuotaSummary';

it.skipIf(process.platform === 'win32')('keeps Antigravity launch and discovery usable after a quota 401 and reports revoked credentials separately', async () => {
  const testDir = run.testDir('antigravity-connected-account-quota');
  const server = await startServerLight({ testDir, dbProvider: 'sqlite', extraEnv: {
    HAPPIER_FEATURE_CONNECTED_SERVICES__ENABLED: '1',
    HAPPIER_FEATURE_CONNECTED_SERVICES_QUOTAS__ENABLED: '1',
  } });
  let daemon: StartedDaemon | undefined;
  try {
    const cliHomeDir = join(testDir, 'cli-home');
    const workspace = join(testDir, 'workspace');
    const install = join(cliHomeDir, 'tools', 'dep.antigravity.agy-acp-server', 'current');
    await Promise.all([mkdir(workspace, { recursive: true }), mkdir(install, { recursive: true })]);
    // Replace the native Agent process. Session creation still uses the real ACP client.
    const acpScript = String.raw`#!/usr/bin/env node
const readline = require('node:readline');
readline.createInterface({ input: process.stdin }).on('line', line => {
  const request = JSON.parse(line);
  if (request.id === undefined) return;
  const result = request.method === 'initialize'
    ? { protocolVersion: 1, agentCapabilities: { loadSession: true }, authMethods: [] }
    : request.method === 'session/new' ? { sessionId: 'agy-quota-fixture-' + process.pid }
    : request.method === 'session/prompt' ? { stopReason: 'end_turn' } : {};
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: request.id, result }) + '\n');
});
`;
    await Promise.all([
      writeFile(join(install, 'agy_acp_server.par'), acpScript, { mode: 0o755 }),
      writeFile(join(install, '.happier-managed-version'), '1.3.0'),
      writeFile(join(install, '.happier-managed-executable-sha256'), `sha256:${createHash('sha256').update(acpScript).digest('hex')}`),
    ]);
    const auth = await createTestAuth(server.baseUrl);
    const { serverId } = await seedCliAuthForTestAccount({ cliHome: cliHomeDir, serverUrl: server.baseUrl, auth, mode: 'legacy' });
    const headers = { Authorization: `Bearer ${auth.token}`, 'Content-Type': 'application/json' };
    const credentialUrl = `${server.baseUrl}/v4/connect/qualified/credential`;
    const seeded = await fetchJson(`${credentialUrl}`, { method: 'POST', headers, body: JSON.stringify({
      ref, authenticationModeId: 'oauth-personal', expectedCredentialRevision: null,
      metadata: { displayName: 'Fixture Antigravity account', scopes: [] },
      content: sealQualifiedConnectedAccountContentEnvelope({
        kind: 'credential', accountMode: 'e2ee', material: { type: 'legacy', secret: auth.accountSigningSeed },
        payload: { v: 1, values: { accessToken: 'expired-agy-fixture', refreshToken: 'agy-refresh-fixture', expiresAtMs: '1' } },
        randomBytes,
      }),
    }) });
    expect(seeded.status).toBe(200);

    const providerPreload = join(testDir, 'agy-provider-fetch.mjs');
    await writeFile(providerPreload, `
const realFetch = globalThis.fetch;
globalThis.fetch = async (input, init) => {
  const url = input instanceof Request ? input.url : String(input);
  if (url === ${JSON.stringify(ANTIGRAVITY_OAUTH_PROFILE.tokenUrl)}) {
    if (new URLSearchParams(new TextDecoder().decode(init.body)).get('refresh_token') !== 'agy-refresh-fixture') {
      return Response.json({ error: 'invalid_grant' }, { status: 400 });
    }
    return Response.json({ access_token: 'fresh-agy-fixture', expires_in: 3600 });
  }
  if (['cloudcode-pa.googleapis.com', 'daily-cloudcode-pa.googleapis.com'].includes(new URL(url).hostname)) {
    if (new Headers(init.headers).get('authorization') !== 'Bearer fresh-agy-fixture') {
      return Response.json({}, { status: 503 });
    }
    if (url === 'https://cloudcode-pa.googleapis.com/v1internal:loadCodeAssist') {
      return Response.json({ cloudaicompanionProject: 'agy-private-project-fixture', currentTier: { name: 'Fixture' } });
    }
    if (url === ${JSON.stringify(quotaEndpoint)}) {
      return Response.json({ error: 'agy-private-response-fixture', signIn: 'https://accounts.google.com/agy-private-link-fixture' }, { status: 401 });
    }
    throw new Error('Unexpected quota fixture endpoint');
  }
  return realFetch(input, init);
};
`);
    const env: NodeJS.ProcessEnv = {
      ...process.env, CI: '1', HAPPIER_VARIANT: 'dev', HOME: cliHomeDir, HAPPIER_HOME_DIR: cliHomeDir,
      HAPPIER_FIRST_PARTY_INSTALL_HOME: cliHomeDir, HAPPIER_ACTIVE_SERVER_ID: serverId,
      HAPPIER_SERVER_URL: server.baseUrl, HAPPIER_WEBAPP_URL: server.baseUrl, HAPPIER_DISABLE_CAFFEINATE: '1',
      GEMINI_HOME: join(testDir, 'gemini-native-home'), HAPPIER_CONNECTED_SERVICES_REFRESH_ENABLED: '1',
      HAPPIER_CONNECTED_SERVICES_QUOTAS_DISCOVERY_ENABLED: '1', HAPPIER_CONNECTED_SERVICES_QUOTAS_TICK_MS: '5000',
      HAPPIER_E2E_PROVIDER_USE_CLI_SOURCE_ENTRYPOINT: '1',
    };
    daemon = await startTestDaemon({ testDir, happyHomeDir: cliHomeDir, env: {
      ...env, NODE_OPTIONS: [env.NODE_OPTIONS, `--import=${pathToFileURL(providerPreload).href}`].filter(Boolean).join(' '),
    } });
    const cliLaunchSpec = await resolveCliTestLaunchSpec({ testDir, env }, { preferSourceEntrypoint: true });
    const cli = (label: string, args: string[]) => runCliJson({ testDir, cliHomeDir, serverUrl: server.baseUrl,
      webappUrl: server.baseUrl, env, label, args, cliLaunchSpec, acceptedExitCodes: [1], timeoutMs: 120_000 });
    const launch = (label: string) => cli(label, ['session', 'create', '--agent', 'agent:happier.agent.antigravity/antigravity', '--path', workspace,
      '--auth', 'cs:default', '--prompt', 'Reply from the ACP fixture.', '--json']);
    expect((await launch('refresh-before-quota')).ok).toBe(true);

    const logPath = daemon.state.daemonLogPath;
    if (!logPath) throw new Error('Missing daemon log path');
    const quotaDiagnostic = async () => (await readFile(logPath, 'utf8')).split('\n').find(line =>
      line.includes('Google Antigravity quota request failed') && line.includes('"status":401'));
    await waitFor(async () => Boolean(await quotaDiagnostic()), { timeoutMs: 60_000, context: 'Antigravity quota 401 on refreshed token' });
    const diagnostic = await quotaDiagnostic();
    expect(diagnostic).toContain(`"requestEndpoint":${JSON.stringify(quotaEndpoint)}`);
    expect(diagnostic).not.toMatch(/fresh-agy-fixture|agy-refresh-fixture|agy-private-|accounts\.google\.com/);
    expect((await launch('after-quota-401')).ok).toBe(true);

    const profilesUrl = `${server.baseUrl}/v4/connect/qualified/accounts?${new URLSearchParams({ service: JSON.stringify(service) })}`;
    const profiles = await fetchJson<{ accounts: QualifiedConnectedAccountProfileV4[] }>(profilesUrl, { headers });
    expect(profiles.status).toBe(200);
    const profile = profiles.data.accounts.find(account => account.ref.accountId === ref.accountId);
    if (profile?.revisionSemantics !== 'revisioned') throw new Error('Missing revisioned Antigravity profile');
    expect(profile.status).toBe('connected');
    const setHealth = async (health: ConnectedServiceCredentialHealthV1) => {
      const result = await fetchJson(`${credentialUrl}/health`, { method: 'PATCH', headers, body: JSON.stringify({
        ref, expectedCredentialRevision: profile.credentialRevision,
        expectedConfigurationRevision: profile.configurationRevision, health,
      }) });
      expect(result.status).toBe(200);
    };
    // Pause background health work while checking the deliberately seeded presentation states.
    await daemon.stop();
    daemon = await startTestDaemon({ testDir: join(testDir, 'presentation-daemon'), happyHomeDir: cliHomeDir, cliLaunchSpec, env: {
      ...env, HAPPIER_CONNECTED_SERVICES_REFRESH_ENABLED: '0',
      HAPPIER_BUILD_FEATURES_DENY: 'connectedServices.quotas',
    } });
    await setHealth({ v: 1, status: 'refresh_failed_retryable', reconnectRequired: false });
    const statusStdout = join(testDir, 'connect-status.stdout.log');
    await runLoggedCommand({ command: cliLaunchSpec.command, args: [...cliLaunchSpec.args, 'connect', 'status'],
      cwd: cliLaunchSpec.cwd ?? repoRootDir(), env: { ...env, ...cliLaunchSpec.env, NO_COLOR: '1' },
      stdoutPath: statusStdout, stderrPath: join(testDir, 'connect-status.stderr.log'), timeoutMs: 120_000 });
    expect(await readFile(statusStdout, 'utf8')).toMatch(/Google Antigravity: connected/);
    const inventory = await cli('connected-services-discovery', ['actions', 'invoke', 'sessions.spawn.connected_services.list',
      '--input-json', JSON.stringify({ agentId: 'antigravity', includeUnavailable: false }), '--json']);
    expect(inventory).toMatchObject({ ok: true, data: {
      items: expect.arrayContaining([expect.objectContaining({ value: `${serviceKey}:profile:default` })]),
      profileOptionsByServiceId: { [serviceKey]: expect.arrayContaining([
        expect.objectContaining({ profileId: 'default', status: 'refresh_failed_retryable' }),
      ]) },
    } });
    expect((await launch('retryable-health')).ok).toBe(true);

    await setHealth({ v: 1, status: 'needs_reauth', reconnectRequired: true, lastRefreshFailureKind: 'invalid_grant' });
    expect(await launch('revoked-credential')).toMatchObject({
      ok: false, error: { launchError: { code: 'connected_service_credential_reconnect_required' } },
    });
  } finally {
    await daemon?.stop().catch(() => {});
    await server.stop();
  }
}, 600_000);
