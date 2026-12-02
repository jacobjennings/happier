import { afterEach, describe, expect, it } from 'vitest';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { chmod, mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { AGY_OAUTH_TOKEN_URL } from '@happier-dev/agents';
import {
  AGY_ACP_SERVER_VERSION,
  buildConnectedServiceCredentialRecord,
  sealAccountScopedBlobCiphertext,
  withConnectedServiceReaderSupport,
} from '@happier-dev/protocol';

import { createRunDirs } from '../../src/testkit/runDir';
import { startServerLight, type StartedServer } from '../../src/testkit/process/serverLight';
import { createTestAuth } from '../../src/testkit/auth';
import { seedCliAuthForServer } from '../../src/testkit/cliAuth';
import { startTestDaemon, type StartedDaemon } from '../../src/testkit/daemon/daemon';
import { fetchJson } from '../../src/testkit/http';
import { runCliJson } from '../../src/testkit/uiE2e/cliJson';
import { waitFor } from '../../src/testkit/timing';

const run = createRunDirs({ runLabel: 'core' });
const quotaEndpoint = 'https://daily-cloudcode-pa.googleapis.com/v1internal:retrieveUserQuotaSummary';
const reconnectRequired = 'connected_service_credential_reconnect_required';

describe('core e2e: Antigravity ACP session path', () => {
  let server: StartedServer | null = null;
  let daemon: StartedDaemon | null = null;

  afterEach(async () => {
    await daemon?.stop();
    daemon = null;
    await server?.stop();
    server = null;
  });

  async function startFixture(name: string, connectedAuth?: 'usable' | 'revoked') {
    const testDir = run.testDir(`${name}-${randomUUID()}`);
    const relay = await startServerLight({
      testDir, dbProvider: 'sqlite',
      extraEnv: {
        HAPPIER_FEATURE_CONNECTED_SERVICES__ENABLED: '1',
        HAPPIER_FEATURE_CONNECTED_SERVICES_QUOTAS__ENABLED: connectedAuth === 'usable' ? '1' : '0',
      },
    });
    server = relay;
    const auth = await createTestAuth(relay.baseUrl);
    const cliHome = resolve(testDir, 'cli-home');
    const workspace = resolve(testDir, 'zzz-workspace with spaces');
    const managedRoot = join(cliHome, 'tools', 'agy-acp-server');
    const current = join(managedRoot, 'current');
    await mkdir(current, { recursive: true });
    await mkdir(workspace, { recursive: true });
    const capturePath = join(testDir, 'agy-session-new.jsonl');
    const executable = join(current, 'agy_acp_server.par');
    const source = `#!/usr/bin/env node
const fs = require('node:fs');
const readline = require('node:readline');
readline.createInterface({ input: process.stdin }).on('line', line => {
  const request = JSON.parse(line);
  if (request.id === undefined) return;
  let result = {};
  if (request.method === 'initialize') {
    result = { protocolVersion: 1, agentCapabilities: { loadSession: true }, authMethods: [] };
  } else if (request.method === 'session/new') {
    fs.appendFileSync(${JSON.stringify(capturePath)}, JSON.stringify({ cwd: process.cwd(), request: request.params }) + '\\n');
    result = { sessionId: 'agy-path-fixture-' + process.pid };
  } else if (request.method === 'session/prompt') {
    result = { stopReason: 'end_turn' };
  }
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: request.id, result }) + '\\n');
});
`;
    await writeFile(executable, source);
    await chmod(executable, 0o755);
    const metadata = await stat(executable);
    await writeFile(join(managedRoot, 'install-state.json'), JSON.stringify({
      installedVersion: AGY_ACP_SERVER_VERSION,
      executableSha256: createHash('sha256').update(source).digest('hex'),
      executableSize: metadata.size,
      executableMtimeMs: metadata.mtimeMs,
      lastInstallLogPath: null,
    }));
    const secret = Uint8Array.from(randomBytes(32));
    const { serverId } = await seedCliAuthForServer({
      cliHome, serverUrl: relay.baseUrl, token: auth.token, secret,
    });
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      CI: '1', HAPPIER_VARIANT: 'dev', HAPPIER_HOME_DIR: cliHome,
      HAPPIER_SERVER_URL: relay.baseUrl, HAPPIER_WEBAPP_URL: relay.baseUrl,
      HAPPIER_ACTIVE_SERVER_ID: serverId,
      HAPPIER_DISABLE_CAFFEINATE: '1',
      HAPPIER_E2E_PROVIDER_USE_CLI_SOURCE_ENTRYPOINT: '1',
      HAPPIER_LOG_LEVEL: 'info',
      GEMINI_HOME: join(testDir, 'gemini-native-home'),
      HAPPIER_CONNECTED_SERVICES_REFRESH_ENABLED: '1',
      HAPPIER_CONNECTED_SERVICES_REFRESH_TICK_MS: '300000',
      HAPPIER_CONNECTED_SERVICES_QUOTAS_DISCOVERY_ENABLED: '1',
      HAPPIER_CONNECTED_SERVICES_QUOTAS_TICK_MS: '5000',
      HAPPIER_CONNECTED_SERVICES_QUOTAS_LOOP_JITTER_MS: '0',
      HAPPIER_CONNECTED_SERVICES_QUOTAS_FAILURE_BACKOFF_MIN_MS: '1000',
      HAPPIER_CONNECTED_SERVICES_QUOTAS_FAILURE_BACKOFF_MAX_MS: '1000',
    };
    const profilesUrl = withConnectedServiceReaderSupport(`${relay.baseUrl}/v2/connect/antigravity/profiles`);
    const headers = { Authorization: `Bearer ${auth.token}`, 'Content-Type': 'application/json' };
    if (connectedAuth) {
      const expiresAt = Date.now() - 60_000;
      const record = buildConnectedServiceCredentialRecord({
        now: Date.now(), serviceId: 'antigravity', profileId: 'default', kind: 'oauth', expiresAt,
        oauth: { accessToken: 'expired-agy-fixture', refreshToken: 'agy-refresh-fixture', idToken: null,
          scope: null, tokenType: 'Bearer', providerAccountId: 'agy-fixture-account', providerEmail: null },
      });
      const ciphertext = sealAccountScopedBlobCiphertext({
        kind: 'connected_service_credential', material: { type: 'legacy', secret }, payload: record, randomBytes,
      });
      const put = await fetchJson<{ success: boolean }>(`${relay.baseUrl}/v2/connect/antigravity/profiles/default/credential`, {
        method: 'POST', headers,
        body: JSON.stringify({ sealed: { format: 'account_scoped_v1', ciphertext },
          metadata: { kind: 'oauth', providerAccountId: 'agy-fixture-account', expiresAt } }),
        timeoutMs: 20_000,
      });
      expect(put.status).toBe(200);
      expect(put.data?.success).toBe(true);

      // Replace HTTP calls to Google in the daemon only. A quota 401 requires the
      // newly issued token, so retryable health proves this sequence ran in order.
      const providerPreload = join(testDir, 'agy-provider-fetch.mjs');
      await writeFile(providerPreload, `
const realFetch = globalThis.fetch;
globalThis.fetch = async (input, init) => {
  const url = input instanceof Request ? input.url : String(input);
  if (url === ${JSON.stringify(AGY_OAUTH_TOKEN_URL)}) {
    return ${connectedAuth === 'revoked'
      ? "Response.json({ error: 'invalid_grant' }, { status: 400 })"
      : "Response.json({ access_token: 'fresh-agy-fixture', expires_in: 3600, token_type: 'Bearer' })"};
  }
  const { hostname } = new URL(url);
  if (hostname === 'cloudcode-pa.googleapis.com' || hostname === 'daily-cloudcode-pa.googleapis.com') {
    if (new Headers(init?.headers).get('authorization') !== 'Bearer fresh-agy-fixture') {
      return Response.json({}, { status: 503 });
    }
    if (url === 'https://cloudcode-pa.googleapis.com/v1internal:loadCodeAssist') {
      return Response.json({ cloudaicompanionProject: 'fixture-project', currentTier: { name: 'Fixture' } });
    }
    if (url === ${JSON.stringify(quotaEndpoint)}) {
      return Response.json({ error: { message: 'agy-private-provider-response-fixture' } }, { status: 401 });
    }
    throw new Error('Unexpected Google quota fixture request');
  }
  return realFetch(input, init);
};
`);
      daemon = await startTestDaemon({ testDir, happyHomeDir: cliHome, env: {
        ...env, NODE_OPTIONS: [env.NODE_OPTIONS, `--import=${pathToFileURL(providerPreload).href}`].filter(Boolean).join(' '),
      } });
    } else {
      daemon = await startTestDaemon({ testDir, happyHomeDir: cliHome, env });
    }

    return {
      workspace,
      capturePath,
      daemonLogPath: daemon.state.daemonLogPath,
      readProfiles: () => fetchJson<{ profiles: Array<{ profileId: string; status: string; health?: unknown }> }>(profilesUrl, { headers }),
      launch: (selector: string, label: string) => runCliJson({
        testDir, cliHomeDir: cliHome, serverUrl: relay.baseUrl, webappUrl: relay.baseUrl,
        env, label,
        args: ['session', 'create', '--backend', 'agent:agy', '--path', workspace,
          '--auth', selector, '--prompt', 'Report the current directory.', '--json'],
        timeoutMs: 120_000,
        launchOptions: { preferSourceEntrypoint: true, skipSharedDepsBuild: true },
      }),
    };
  }

  // This fixture substitutes the native Google process boundary with a POSIX
  // executable. The real CLI, daemon, catalog and ACP client remain in use.
  it.skipIf(process.platform === 'win32')('passes --path to both process cwd and session/new', async () => {
    const { workspace, capturePath, launch } = await startFixture('agy-session-path');
    expect((await launch('native', 'agy.create')).ok).toBe(true);
    await waitFor(async () => {
      const text = await readFile(capturePath, 'utf8').catch(() => '');
      return text.trim().length > 0;
    }, { timeoutMs: 60_000, context: 'agy ACP session/new' });
    const captures: unknown[] = (await readFile(capturePath, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
    expect(captures).toEqual(expect.arrayContaining([
      expect.objectContaining({ cwd: workspace, request: expect.objectContaining({ cwd: workspace }) }),
    ]));
  }, 240_000);

  it.skipIf(process.platform === 'win32')('launches cs:default after quota returns 401 on a refreshed credential', async () => {
    const fixture = await startFixture('agy-quota-unauthorized', 'usable');
    const first = await fixture.launch('cs:default', 'agy.refresh-on-spawn');
    expect(first.ok).toBe(true);
    await waitFor(async () => {
      const result = await fixture.readProfiles();
      return result.data?.profiles?.some((profile) => profile.profileId === 'default' && profile.status === 'refresh_failed_retryable') === true;
    }, { timeoutMs: 45_000, context: 'quota 401 persisted as retryable credential health' });
    expect((await fixture.readProfiles()).data?.profiles).toEqual([
      expect.objectContaining({ profileId: 'default', status: 'refresh_failed_retryable', health: expect.objectContaining({
        reconnectRequired: false, providerHttpStatus: 401,
      }) }),
    ]);
    const second = await fixture.launch('cs:default', 'agy.launch-after-quota-401');
    expect(second.ok).toBe(true);

    const logPath = fixture.daemonLogPath;
    if (!logPath) throw new Error('missing daemon log path');
    const readQuotaDiagnostic = async () => (await readFile(logPath, 'utf8')).split('\n').find((line) =>
      line.includes('[ConnectedServices] Quota refresh unavailable') && line.includes('"status":401'));
    await waitFor(async () => Boolean(await readQuotaDiagnostic()), { timeoutMs: 10_000 });
    const diagnostic = await readQuotaDiagnostic();
    expect(diagnostic).toContain(`"requestEndpoint":${JSON.stringify(quotaEndpoint)}`);
    expect(diagnostic).not.toMatch(/fresh-agy-fixture|agy-refresh-fixture|agy-private-provider-response-fixture/);
  }, 240_000);

  it.skipIf(process.platform === 'win32')('reports reconnect for revoked Antigravity OAuth on preflight and subsequent launches', async () => {
    const fixture = await startFixture('agy-revoked-credential', 'revoked');
    const first = await fixture.launch('cs:default', 'agy.revoked-on-spawn');
    expect(first).toMatchObject({ ok: false, error: { message: reconnectRequired } });
    expect((await fixture.readProfiles()).data?.profiles).toEqual([
      expect.objectContaining({ profileId: 'default', status: 'needs_reauth', health: expect.objectContaining({
        reconnectRequired: true, lastRefreshFailureKind: 'invalid_grant',
      }) }),
    ]);
    const second = await fixture.launch('cs:default', 'agy.revoked-after-latch');
    expect(second).toMatchObject({ ok: false, error: { message: reconnectRequired } });
  }, 240_000);
});
