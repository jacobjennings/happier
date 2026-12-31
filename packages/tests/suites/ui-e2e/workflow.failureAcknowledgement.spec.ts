import { test, expect, type BrowserContext, type Page, type Request, type Response } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { EXTERNAL_ACTION_RESPONSE_MAX_SERIALIZED_BYTES, WorkflowRunSummaryV1Schema } from '@happier-dev/protocol';

import { createTestAuthMtls } from '../../src/testkit/auth';
import { repoRootDir } from '../../src/testkit/paths';
import { startServerLight, type StartedServer } from '../../src/testkit/process/serverLight';
import { startUiWeb, resolveUiWebBeforeAllTimeoutMs, type StartedUiWeb } from '../../src/testkit/process/uiWeb';
import { createRunDirs } from '../../src/testkit/runDir';
import { buildCredentialsAuthBootstrapStorageSnapshot } from '../../src/testkit/uiE2e/buildAuthBootstrapStorageSnapshot';
import { gotoDomContentLoadedWithRetries, normalizeLoopbackBaseUrl } from '../../src/testkit/uiE2e/pageNavigation';
import { seedDismissedPendingSetupIntent } from '../../src/testkit/uiE2e/pendingSetupIntent';
import { installAuthBootstrapStorageSnapshot } from '../../src/testkit/uiE2e/readLegacyAuthSecretFromLocalStorage';
import { createPlainSession, resolveCanonicalServerIdForUi } from '../../src/testkit/uiE2e/sessionFoldersDrag';

const runs = createRunDirs({ runLabel: 'ui-e2e-workflow-failure' });
// The web export clears the compile-time persistence scope. Playwright contexts isolate accounts.
const storageScope = '';
const storagePath = '/v3/automations/runs/workflow-storage';
const issuer = 'happier-ui-e2e-workflow-failure';

type Failure = { runId: string; revision: number; failedAt: string; holdId: string | null };
type SeededFailures = { shared: Failure; beforeSnapshot: Failure; peek: Failure };
type StorageRequest = { operation: string; runId?: string; request?: { runIds?: string[] } };

function storageRequest(request: Request, home: string): StorageRequest | null {
  if (request.method() !== 'POST' || request.url() !== home + storagePath) return null;
  return request.postDataJSON() as StorageRequest;
}

async function homeRequest(home: string, token: string, path: string, data?: object) {
  const response = await fetch(home + path, {
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    ...(data ? { method: 'POST', body: JSON.stringify(data) } : {}),
  });
  expect(response.status, path).toBe(200);
  return await response.json();
}

async function exactSummary(home: string, token: string, runId: string) {
  const payload = await homeRequest(home, token, storagePath, {
    operation: 'list', request: { runId }, pageByteLimit: EXTERNAL_ACTION_RESPONSE_MAX_SERIALIZED_BYTES,
  });
  expect(payload.runs).toHaveLength(1);
  return WorkflowRunSummaryV1Schema.parse(payload.runs[0]);
}

test('acknowledges a presented owner failure through the same Home and keeps its independent hold', async ({ browser }, testInfo) => {
  const env = { ...process.env, HAPPIER_E2E_UI_WEB_MODE: 'export', HAPPIER_E2E_UI_WEB_EXPORT_FALLBACK_TO_METRO: '0' };
  test.setTimeout(resolveUiWebBeforeAllTimeoutMs(env));
  const testDir = runs.testDir(`home-${randomUUID()}`);
  const root = repoRootDir();
  const sourceSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim();
  let server: StartedServer | undefined;
  let ui: StartedUiWeb | undefined;
  const contexts: BrowserContext[] = [];
  try {
    server = await startServerLight({
      testDir, dbProvider: 'sqlite',
      extraEnv: {
        HAPPIER_RELEASE_SOURCE_SHA: sourceSha,
        HAPPIER_E2E_PROVIDER_USE_SERVER_SOURCE_ENTRYPOINT: '1',
        HAPPIER_FEATURE_AUTOMATIONS__ENABLED: '1',
        HAPPIER_FEATURE_WORKFLOWS__ENABLED: '1',
        HAPPIER_FEATURE_TEAMS__ENABLED: '1',
        HAPPIER_FEATURE_E2EE__KEYLESS_ACCOUNTS_ENABLED: '1',
        HAPPIER_FEATURE_ENCRYPTION__STORAGE_POLICY: 'optional',
        HAPPIER_FEATURE_ENCRYPTION__DEFAULT_ACCOUNT_MODE: 'plain',
        HAPPIER_FEATURE_AUTH_MTLS__ENABLED: '1',
        HAPPIER_FEATURE_AUTH_MTLS__MODE: 'forwarded',
        HAPPIER_FEATURE_AUTH_MTLS__TRUST_FORWARDED_HEADERS: '1',
        HAPPIER_FEATURE_AUTH_MTLS__AUTO_PROVISION: '1',
        HAPPIER_FEATURE_AUTH_MTLS__IDENTITY_SOURCE: 'san_email',
        HAPPIER_FEATURE_AUTH_MTLS__ALLOWED_EMAIL_DOMAINS: 'example.com',
        HAPPIER_FEATURE_AUTH_MTLS__ALLOWED_ISSUERS: issuer,
        HAPPIER_FEATURE_AUTH_MTLS__FORWARDED_EMAIL_HEADER: 'x-happier-client-cert-email',
        HAPPIER_FEATURE_AUTH_MTLS__FORWARDED_ISSUER_HEADER: 'x-happier-client-cert-issuer',
        HAPPIER_FEATURE_AUTH_MTLS__FORWARDED_FINGERPRINT_HEADER: 'x-happier-client-cert-sha256',
      },
    });
    const home = server.baseUrl;
    const version = await homeRequest(home, '', '/v1/version');
    expect(version).toEqual({ ok: true, source_sha: sourceSha });
    const [owner, viewer] = await Promise.all(['owner', 'viewer'].map(async role => {
      const { token } = await createTestAuthMtls(home, { email: `${role}@example.com`, issuer, fingerprint: role });
      const profile = await homeRequest(home, token, '/v1/account/profile');
      expect(profile.id).toEqual(expect.any(String));
      return { token, id: String(profile.id) };
    }));

    const machineId = randomUUID();
    const sessionId = await createPlainSession({ baseUrl: home, token: owner.token, machineId, rootPath: '/repo',
      title: 'Workflow Work peek fixture', tagPrefix: 'workflow-failure-peek' });
    const fixturePath = join(testDir, 'workflow-fixture.json');
    execFileSync('pnpm', ['exec', 'tsx', 'sources/testkit/seedWorkflowFailureBrowserFixture.ts',
      server.dataDir, fixturePath, owner.id, viewer.id, sessionId, machineId],
    { cwd: join(root, 'apps/server'), stdio: 'inherit' });
    const { shared, beforeSnapshot, peek } = JSON.parse(await readFile(fixturePath, 'utf8')) as SeededFailures;
    const serverIdentityId = await resolveCanonicalServerIdForUi(home);

    ui = await startUiWeb({ testDir, env: { ...env, EXPO_PUBLIC_DEBUG: '1', EXPO_PUBLIC_HAPPIER_SERVER_URL: home } });
    expect(ui.mode).toBe('export');
    const uiUrl = normalizeLoopbackBaseUrl(ui.baseUrl);
    const loadedScripts = new Set<string>();

    async function openBrowser(account: { token: string; id: string }, width: number) {
      const context = await browser.newContext({ viewport: { width, height: 920 }, locale: 'en-US' });
      contexts.push(context);
      const page = await context.newPage();
      page.on('response', response => {
        if (response.ok() && new URL(response.url()).origin === uiUrl && response.request().resourceType() === 'script') {
          loadedScripts.add(new URL(response.url()).pathname);
        }
      });
      const acknowledgements: StorageRequest[] = [];
      page.on('request', request => {
        const body = storageRequest(request, home);
        if (body?.operation === 'read_state.set') acknowledgements.push(body);
      });
      await installAuthBootstrapStorageSnapshot(page, buildCredentialsAuthBootstrapStorageSnapshot({
        serverUrl: home, serverIdentityId, credentials: { token: account.token }, storageScope,
      }));
      await seedDismissedPendingSetupIntent(page, storageScope, { serverUrl: home, serverIdentityId, accountId: account.id });
      return { context, page, acknowledgements };
    }

    async function loadInboxRow(page: Page, failure: Failure) {
      const view = failure.holdId === null ? 'updates' : 'needs_you';
      await gotoDomContentLoadedWithRetries(page, `${uiUrl}/inbox?view=${view}`);
      const row = page.getByTestId(`inbox.run.${failure.runId}`);
      await expect(row).toBeVisible();
      return row;
    }

    async function expectVisibleFailure(page: Page, withinPeek = false) {
      const outcome = withinPeek
        ? page.getByTestId('workflow-run-peek').getByTestId('workflow-run-outcome')
        : page.getByTestId('workflow-run-outcome');
      await expect(outcome).toBeVisible();
      await expect(outcome).toContainText(/failed/i);
    }

    // Use a fresh browser Account session for the granted reader. Confirm the owner notice is still unseen
    // after the reader has actually opened the failed Run and the viewer's browser has closed.
    const team = await openBrowser(viewer, 390);
    expect(await exactSummary(home, viewer.token, shared.runId)).toMatchObject({ id: shared.runId, ownerAccountId: owner.id });
    const teamRow = await loadInboxRow(team.page, shared);
    await teamRow.click();
    await expectVisibleFailure(team.page);
    await team.context.close();
    expect(team.acknowledgements).toEqual([]);
    expect(await exactSummary(home, owner.token, shared.runId)).toMatchObject({ failureUnseen: true, attentionSeenFailureAt: null });

    const passive = await openBrowser(owner, 1440);
    await gotoDomContentLoadedWithRetries(passive.page, `${uiUrl}/session/${sessionId}`);
    await passive.page.getByTestId('session-action-rail:agents').click();
    await passive.page.getByTestId(`session-work-row:run:${peek.runId}`).click();
    await expectVisibleFailure(passive.page, true);
    await passive.context.close();
    expect(passive.acknowledgements).toEqual([]);
    expect(await exactSummary(home, owner.token, peek.runId)).toMatchObject({ failureUnseen: true, attentionSeenFailureAt: null });

    for (const failure of [shared, beforeSnapshot]) {
      const active = await openBrowser(owner, 390);
      const row = await loadInboxRow(active.page, failure);
      expect(active.acknowledgements).toEqual([]);
      expect(await exactSummary(home, owner.token, failure.runId)).toMatchObject({
        revision: failure.revision, finishedAt: failure.failedAt, failureUnseen: true, attentionSeenFailureAt: null,
      });
      const isAcknowledgement = (response: Response) => storageRequest(response.request(), home)?.operation === 'read_state.set';
      const acknowledged = active.page.waitForResponse(isAcknowledgement);
      const refreshed = active.page.waitForResponse(async response => {
        const request = storageRequest(response.request(), home);
        if (!response.ok() || request?.operation !== 'list' || request.request?.runIds?.length !== 1
            || request.request.runIds[0] !== failure.runId) return false;
        const body = await response.json();
        return body.runs?.some((row: { id: string; attentionSeenFailureAt?: string }) =>
          row.id === failure.runId && row.attentionSeenFailureAt === failure.failedAt) === true;
      });
      const [, write, read] = await Promise.all([
        row.click().then(() => expectVisibleFailure(active.page)),
        acknowledged,
        refreshed,
      ]);
      expect(write.status()).toBe(200);
      expect(await write.json()).toEqual({ runId: failure.runId, attentionSeenFailureAt: failure.failedAt });
      const summary = { id: failure.runId, revision: failure.revision, finishedAt: failure.failedAt,
        failureUnseen: false, attentionSeenFailureAt: failure.failedAt, invocationAttentionRequired: failure.holdId !== null,
        heldCount: failure.holdId === null ? 0 : 1 };
      expect((await read.json()).runs).toEqual([expect.objectContaining(summary)]);
      expect(await exactSummary(home, owner.token, failure.runId)).toMatchObject(summary);
      if (failure.holdId) {
        await expect(active.page.getByTestId(`workflow-run-needs-you-${failure.holdId}`)).toBeVisible();
      }
      // Back to the mounted Inbox: the hold stays in Needs You and the failure-only update disappears.
      await active.page.goBack();
      await expect(active.page.getByTestId('inbox.screen')).toBeVisible();
      const inboxRow = active.page.getByTestId(`inbox.run.${failure.runId}`);
      if (failure.holdId) await expect(inboxRow).toBeVisible();
      else await expect(inboxRow).toHaveCount(0);
      await active.context.close();
      expect(active.acknowledgements).toEqual([{
        operation: 'read_state.set', runId: failure.runId, revision: failure.revision, failedAt: failure.failedAt,
      }]);
    }

    expect(loadedScripts.size).toBeGreaterThan(0);
    const identity = { ui: { mode: ui.mode, sourceSha, loadedScripts: [...loadedScripts].sort() },
      home: { origin: home, sourceSha: version.source_sha, storage: 'sqlite' } };
    await testInfo.attach('loaded-ui-and-home-revision', { body: JSON.stringify(identity), contentType: 'application/json' });
    console.log('WORKFLOW_FAILURE_BROWSER_IDENTITY', JSON.stringify(identity));
  } finally {
    await Promise.allSettled(contexts.map(context => context.close()));
    try {
      await ui?.stop();
    } finally {
      await server?.stop();
    }
  }
});
