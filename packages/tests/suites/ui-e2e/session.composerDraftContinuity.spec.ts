import { test, expect, type Browser, type BrowserContext, type Page } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import { mkdir, readdir, readFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { createPlainSessionOwnerMetadataEnvelopeV1, SessionOwnerMetadataEnvelopeV1Schema } from '@happier-dev/protocol';
import {
    readSessionPendingQueueHoldV1FromMetadata,
    SESSION_PENDING_QUEUE_HOLD_MAX_TTL_MS,
    writeSessionPendingQueueHoldV1ToMetadata,
} from '@happier-dev/protocol/sessions/metadata/sessionPendingQueueHoldV1';

import { createRunDirs } from '../../src/testkit/runDir';
import { createTestAuthMtls } from '../../src/testkit/auth';
import type { StartedDaemon } from '../../src/testkit/daemon/daemon';
import { fetchJson } from '../../src/testkit/http';
import { applyTrustedLocalPluginFixture } from '../../src/testkit/externalSessionLiveLifecycleFixture';
import { buildCurrentManagedStackNativePublicSource } from '../../src/testkit/pluginPlatform/currentManagedStackPluginUiQa';
import { fetchSessionV2, patchSessionMetadataEnvelopeTupleV1 } from '../../src/testkit/sessions';
import { spawnSessionFromDaemon } from '../../src/testkit/uiE2e/spawnSessionFromDaemon';
import { startServerLight, type StartedServer } from '../../src/testkit/process/serverLight';
import { startUiWeb, type StartedUiWeb } from '../../src/testkit/process/uiWeb';
import { authenticateAndStartDaemon } from '../../src/testkit/uiE2e/authenticateAndStartDaemon';
import { gotoDomContentLoadedWithRetries, normalizeLoopbackBaseUrl } from '../../src/testkit/uiE2e/pageNavigation';
import { waitForInitialAppUi } from '../../src/testkit/uiE2e/waitForInitialAppUi';

const run = createRunDirs({ runLabel: 'ui-e2e' });

const IDENTITY_HEADERS = {
    email: 'session-composer-draft-continuity@example.com',
    issuer: 'CN=Example Root CA',
    fingerprint: 'sha256:session-composer-draft-continuity',
} as const;

type SessionCreateResponse = Readonly<{
    session?: Readonly<{ id?: unknown }>;
}>;

type MessageCreateResponse = Readonly<{
    didWrite?: unknown;
}>;

type SeededSession = Readonly<{
    id: string;
    title: string;
}>;

type DraftAddress =
    | Readonly<{ kind: 'newSession'; draftId: string }>
    | Readonly<{ kind: 'session'; sessionId: string }>;

type DraftDocument = Readonly<{
    composer: Readonly<{ text: Readonly<{ value: unknown }> }>;
    target: Readonly<{
        kind: string;
        authoring?: Readonly<Record<string, Readonly<{ value: unknown }>>>;
    }>;
}>;

type DraftReadResponse = Readonly<{
    status?: unknown;
    record?: Readonly<{
        revision?: unknown;
        content?: Readonly<{ t?: unknown; v?: Readonly<{ document?: DraftDocument }> }> | null;
    }>;
}>;

const DRAFT_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function requireString(value: unknown, context: string): string {
    if (typeof value === 'string' && value.trim().length > 0) return value;
    throw new Error(`Missing ${context}`);
}

async function createPlainSession(params: Readonly<{
    baseUrl: string;
    token: string;
    title: string;
}>): Promise<SeededSession> {
    const tag = `composer-draft-${randomUUID()}`;
    const response = await fetchJson<SessionCreateResponse>(`${params.baseUrl}/v1/sessions`, {
        method: 'POST',
        headers: {
            Authorization: `Bearer ${params.token}`,
            'Content-Type': 'application/json',
        },
        body: JSON.stringify({
            tag,
            metadata: JSON.stringify({
                v: 1,
                name: params.title,
                path: `/tmp/${tag}`,
                flavor: 'claude',
            }),
            agentState: null,
            dataEncryptionKey: null,
            encryptionMode: 'plain',
        }),
        timeoutMs: 20_000,
    });

    if (response.status !== 200) {
        throw new Error(`Failed to create seeded session ${params.title} (status=${response.status})`);
    }

    return {
        id: requireString(response.data?.session?.id, `session id for ${params.title}`),
        title: params.title,
    };
}

async function postPlainUserMessage(params: Readonly<{
    baseUrl: string;
    token: string;
    sessionId: string;
    text: string;
}>): Promise<void> {
    const localId = `composer-history-${randomUUID()}`;
    const response = await fetchJson<MessageCreateResponse>(`${params.baseUrl}/v2/sessions/${params.sessionId}/messages`, {
        method: 'POST',
        headers: {
            Authorization: `Bearer ${params.token}`,
            'Content-Type': 'application/json',
            'Idempotency-Key': localId,
        },
        body: JSON.stringify({
            localId,
            content: {
                t: 'plain',
                v: {
                    role: 'user',
                    content: { type: 'text', text: params.text },
                },
            },
        }),
        timeoutMs: 20_000,
    });

    if (response.status !== 200 || response.data?.didWrite !== true) {
        throw new Error(`Failed to seed user message ${localId} (status=${response.status})`);
    }
}

async function openSession(params: Readonly<{
    page: Page;
    uiBaseUrl: string;
    session: SeededSession;
}>): Promise<ReturnType<Page['locator']>> {
    const sessionUrl = `${params.uiBaseUrl}/session/${params.session.id}?happier_hmr=0`;
    await gotoDomContentLoadedWithRetries(params.page, sessionUrl, 180_000);
    const composer = params.page.locator('textarea[data-testid="session-composer-input"]:visible').first();
    if ((await composer.count()) === 0) {
        // The first navigation can be consumed by mTLS auto-login. Re-apply the intended session URL
        // after the account has been provisioned so this helper stays independent of visible session titles.
        await gotoDomContentLoadedWithRetries(params.page, sessionUrl, 180_000);
    }
    if ((await composer.count()) === 0) {
        const sessionListItem = params.page.getByText(params.session.title, { exact: true }).first();
        if ((await sessionListItem.count()) > 0) {
            await sessionListItem.click();
        }
    }
    await expect(composer).toHaveCount(1, { timeout: 120_000 });
    await expect(composer).toBeVisible({ timeout: 120_000 });
    return composer;
}

async function openNewSessionDraft(params: Readonly<{
    page: Page;
    uiBaseUrl: string;
    draftId?: string;
}>): Promise<Readonly<{ draftId: string; composer: ReturnType<Page['getByTestId']> }>> {
    await gotoDomContentLoadedWithRetries(params.page, `${params.uiBaseUrl}/?happier_hmr=0`, 180_000);
    await waitForInitialAppUi({ page: params.page, timeoutMs: 180_000 });
    const target = params.draftId
        ? `${params.uiBaseUrl}/new?draftId=${encodeURIComponent(params.draftId)}&happier_hmr=0`
        : `${params.uiBaseUrl}/new?happier_hmr=0`;
    await gotoDomContentLoadedWithRetries(params.page, target, 180_000);
    const composer = params.page.getByTestId('new-session-composer-input');
    await expect(composer).toBeVisible({ timeout: 120_000 });
    await expect.poll(() => new URL(params.page.url()).searchParams.get('draftId'), { timeout: 60_000 })
        .toMatch(DRAFT_ID_PATTERN);
    const draftId = new URL(params.page.url()).searchParams.get('draftId');
    if (!draftId || !DRAFT_ID_PATTERN.test(draftId)) throw new Error(`Missing canonical draftId in ${params.page.url()}`);
    if (params.draftId) expect(draftId).toBe(params.draftId);
    return { draftId, composer };
}

async function waitForDraftMutation(page: Page, action: () => Promise<void>): Promise<void> {
    const mutation = page.waitForResponse(
        (response) => new URL(response.url()).pathname === '/v1/account/session-drafts/mutate'
            && response.request().method() === 'POST'
            && response.status() === 200,
        { timeout: 60_000 },
    );
    await action();
    await mutation;
}

async function fillAndFlushDraft(page: Page, composer: ReturnType<Page['getByTestId']>, value: string): Promise<void> {
    await waitForDraftMutation(page, async () => {
        await composer.fill(value);
        await composer.blur();
    });
}

async function readDraft(params: Readonly<{
    baseUrl: string;
    token: string;
    address: DraftAddress;
}>): Promise<DraftReadResponse> {
    const response = await fetchJson<DraftReadResponse>(`${params.baseUrl}/v1/account/session-drafts/read`, {
        method: 'POST',
        headers: {
            Authorization: `Bearer ${params.token}`,
            'Content-Type': 'application/json',
        },
        body: JSON.stringify({ address: params.address }),
        timeoutMs: 20_000,
    });
    if (response.status !== 200 || !response.data) {
        throw new Error(`Failed to read session draft (status=${response.status})`);
    }
    return response.data;
}

function requirePlainDraftDocument(response: DraftReadResponse): DraftDocument {
    expect(response.status).toBe('present');
    expect(response.record?.content?.t).toBe('plain');
    const document = response.record?.content?.v?.document;
    if (!document) throw new Error('Missing plain draft document');
    return document;
}

async function openSecondContext(params: Readonly<{
    browser: Browser;
    uiBaseUrl: string;
    draftId: string;
}>): Promise<Readonly<{ context: BrowserContext; page: Page; composer: ReturnType<Page['getByTestId']> }>> {
    const context = await params.browser.newContext();
    const page = await context.newPage();
    const opened = await openNewSessionDraft({ page, uiBaseUrl: params.uiBaseUrl, draftId: params.draftId });
    return { context, page, composer: opened.composer };
}

async function openSecondSessionContext(params: Readonly<{
    browser: Browser;
    uiBaseUrl: string;
    session: SeededSession;
}>): Promise<Readonly<{ context: BrowserContext; page: Page; composer: ReturnType<Page['locator']> }>> {
    const context = await params.browser.newContext();
    const page = await context.newPage();
    const composer = await openSession({ page, uiBaseUrl: params.uiBaseUrl, session: params.session });
    return { context, page, composer };
}

async function selectPermissionMode(page: Page, mode: 'default' | 'yolo'): Promise<void> {
    const compactTrigger = page.getByTestId('agent-input-permission-chip');
    const wizardTrigger = page.getByTestId('new-session-permission-dropdown-trigger');
    const trigger = (await compactTrigger.count()) > 0 ? compactTrigger : wizardTrigger;
    await expect(trigger).toBeVisible({ timeout: 30_000 });
    await trigger.click();
    const option = page.getByTestId(`permission-mode-${mode}`);
    await expect(option).toBeVisible({ timeout: 30_000 });
    await option.click();
}

async function setTextareaScrollTopToEnd(locator: ReturnType<Page['locator']>): Promise<number> {
    return await locator.evaluate((element) => {
        if (!(element instanceof HTMLTextAreaElement)) {
            throw new Error('session composer input is not a textarea');
        }
        element.scrollTop = element.scrollHeight;
        element.dispatchEvent(new Event('scroll', { bubbles: true }));
        return element.scrollTop;
    });
}

async function getTextareaMeasurements(locator: ReturnType<Page['locator']>): Promise<Readonly<{
    clientHeight: number;
    scrollTop: number;
    scrollHeight: number;
}>> {
    return await locator.evaluate((element) => {
        if (!(element instanceof HTMLTextAreaElement)) {
            throw new Error('session composer input is not a textarea');
        }
        return {
            clientHeight: element.clientHeight,
            scrollTop: element.scrollTop,
            scrollHeight: element.scrollHeight,
        };
    });
}

test.describe('ui e2e: session composer draft continuity', () => {
    test.describe.configure({ mode: 'serial' });
    const suiteDir = run.testDir('session-composer-draft-continuity-suite');
    const cliHomeDir = resolve(join(suiteDir, 'cli-home'));

    let server: StartedServer | null = null;
    let ui: StartedUiWeb | null = null;
    let daemon: StartedDaemon | null = null;
    let uiBaseUrl: string | null = null;
    let proxyStop: (() => Promise<void>) | null = null;
    let token: string | null = null;
    let sessionA: SeededSession | null = null;
    let sessionB: SeededSession | null = null;

    test.beforeAll(async () => {
        test.setTimeout(540_000);
        await mkdir(suiteDir, { recursive: true });

        server = await startServerLight({
            testDir: suiteDir,
            dbProvider: 'sqlite',
            extraEnv: {
                HAPPIER_BUILD_FEATURES_DENY: 'sharing.contentKeys',
                HAPPIER_FEATURE_AUTH_LOGIN__KEY_CHALLENGE_ENABLED: '0',
                AUTH_ANONYMOUS_SIGNUP_ENABLED: '0',
                AUTH_SIGNUP_PROVIDERS: '',

                HAPPIER_FEATURE_E2EE__KEYLESS_ACCOUNTS_ENABLED: '1',
                HAPPIER_FEATURE_ENCRYPTION__STORAGE_POLICY: 'optional',
                HAPPIER_FEATURE_ENCRYPTION__DEFAULT_ACCOUNT_MODE: 'plain',
                HAPPIER_FEATURE_SESSIONS_DRAFTS__ENABLED: '1',

                HAPPIER_FEATURE_AUTH_MTLS__ENABLED: '1',
                HAPPIER_FEATURE_AUTH_MTLS__MODE: 'forwarded',
                HAPPIER_FEATURE_AUTH_MTLS__TRUST_FORWARDED_HEADERS: '1',
                HAPPIER_FEATURE_AUTH_MTLS__AUTO_PROVISION: '1',
                HAPPIER_FEATURE_AUTH_MTLS__IDENTITY_SOURCE: 'san_email',
                HAPPIER_FEATURE_AUTH_MTLS__ALLOWED_EMAIL_DOMAINS: 'example.com',
                HAPPIER_FEATURE_AUTH_MTLS__ALLOWED_ISSUERS: IDENTITY_HEADERS.issuer,
                HAPPIER_FEATURE_AUTH_MTLS__FORWARDED_EMAIL_HEADER: 'x-happier-client-cert-email',
                HAPPIER_FEATURE_AUTH_MTLS__FORWARDED_ISSUER_HEADER: 'x-happier-client-cert-issuer',
                HAPPIER_FEATURE_AUTH_MTLS__FORWARDED_FINGERPRINT_HEADER: 'x-happier-client-cert-sha256',

                HAPPIER_FEATURE_AUTH_UI__AUTO_REDIRECT_ENABLED: '1',
                HAPPIER_FEATURE_AUTH_UI__AUTO_REDIRECT_PROVIDER_ID: 'mtls',
            },
        });

        const { startForwardedHeaderProxy } = await import('../../src/testkit/uiE2e/forwardedHeaderProxy');
        const proxy = await startForwardedHeaderProxy({
            targetBaseUrl: server.baseUrl,
            identityHeaders: {
                'x-happier-client-cert-email': IDENTITY_HEADERS.email,
                'x-happier-client-cert-issuer': IDENTITY_HEADERS.issuer,
                'x-happier-client-cert-sha256': IDENTITY_HEADERS.fingerprint,
            },
        });
        proxyStop = proxy.stop;

        const auth = await createTestAuthMtls(server.baseUrl, {
            email: IDENTITY_HEADERS.email,
            issuer: IDENTITY_HEADERS.issuer,
            fingerprint: IDENTITY_HEADERS.fingerprint,
        });
        token = auth.token;

        sessionA = await createPlainSession({ baseUrl: server.baseUrl, token, title: 'Composer draft continuity A' });
        sessionB = await createPlainSession({ baseUrl: server.baseUrl, token, title: 'Composer draft continuity B' });

        await postPlainUserMessage({ baseUrl: server.baseUrl, token, sessionId: sessionA.id, text: 'older session A user prompt' });
        await postPlainUserMessage({ baseUrl: server.baseUrl, token, sessionId: sessionA.id, text: 'newer session A user prompt' });
        await postPlainUserMessage({ baseUrl: server.baseUrl, token, sessionId: sessionB.id, text: 'session B user prompt must stay isolated' });

        ui = await startUiWeb({
            testDir: suiteDir,
            env: {
                ...process.env,
                EXPO_PUBLIC_DEBUG: '1',
                EXPO_PUBLIC_HAPPY_SERVER_URL: proxy.baseUrl,
                EXPO_PUBLIC_HAPPY_STORAGE_SCOPE: `e2e-session-composer-draft-${run.runId}`,
                HAPPIER_E2E_UI_WEB_MODE: 'export',
            },
        });
        uiBaseUrl = normalizeLoopbackBaseUrl(ui.baseUrl);
    });

    test.afterAll(async () => {
        test.setTimeout(120_000);
        await daemon?.stop().catch(() => {});
        await ui?.stop().catch(() => {});
        await proxyStop?.().catch(() => {});
        await server?.stop().catch(() => {});
    });

    test('restores long draft expansion and web scroll position after switching sessions', async ({ page }) => {
        test.setTimeout(420_000);
        if (!server || !uiBaseUrl || !sessionA || !sessionB) throw new Error('missing composer continuity fixtures');

        daemon = await authenticateAndStartDaemon({
            page,
            testDir: suiteDir,
            cliHomeDir,
            serverUrl: server.baseUrl,
            uiBaseUrl,
            createAccount: false,
            accountReadyTimeoutMs: 180_000,
            daemonStartupTimeoutMs: 180_000,
        });

        const longDraft = Array.from({ length: 36 }, (_, index) => `line ${index + 1} composer continuity ${run.runId}`).join('\n');
        const composerA = await openSession({ page, uiBaseUrl, session: sessionA });
        await composerA.fill(longDraft);
        await expect(composerA).toHaveValue(longDraft);

        const expansionToggle = page.getByTestId('agent-input-expand-toggle');
        await expect(expansionToggle).toHaveCount(1, { timeout: 60_000 });
        const collapsedMeasurements = await getTextareaMeasurements(composerA);
        await expansionToggle.click();
        await expect.poll(
            async () => (await getTextareaMeasurements(composerA)).clientHeight,
            { timeout: 30_000 },
        ).toBeGreaterThan(collapsedMeasurements.clientHeight + 8);
        const expandedMeasurements = await getTextareaMeasurements(composerA);
        const savedScrollTop = await setTextareaScrollTopToEnd(composerA);
        expect(savedScrollTop).toBeGreaterThan(0);

        const composerB = await openSession({ page, uiBaseUrl, session: sessionB });
        await expect(composerB).toHaveValue('');

        const restoredComposerA = await openSession({ page, uiBaseUrl, session: sessionA });
        await expect(restoredComposerA).toHaveValue(longDraft);
        await expect.poll(
            async () => (await getTextareaMeasurements(restoredComposerA)).clientHeight,
            { timeout: 30_000 },
        ).toBeGreaterThan(expandedMeasurements.clientHeight - 8);
        await expect.poll(
            async () => (await getTextareaMeasurements(restoredComposerA)).scrollTop,
            { timeout: 30_000 },
        ).toBeGreaterThan(0);
    });

    test('keeps stable UUID identities across reload/resume and preserves multiple new-session drafts', async ({ page }) => {
        test.setTimeout(360_000);
        if (!uiBaseUrl) throw new Error('missing ui base url');

        const draftAText = `new-session draft A ${run.runId}`;
        const draftBText = `new-session draft B ${run.runId}`;
        const draftA = await openNewSessionDraft({ page, uiBaseUrl });
        await fillAndFlushDraft(page, draftA.composer, draftAText);

        await page.reload({ waitUntil: 'domcontentloaded' });
        await expect(page).toHaveURL(new RegExp(`[?&]draftId=${draftA.draftId}(?:&|$)`), { timeout: 60_000 });
        await expect(page.getByTestId('new-session-composer-input')).toHaveValue(draftAText, { timeout: 60_000 });

        await gotoDomContentLoadedWithRetries(page, `${uiBaseUrl}/?happier_hmr=0`, 120_000);
        const rowA = page.getByTestId(`session-draft-row:new-session:${draftA.draftId}`);
        await expect(page.getByTestId('session-drafts-section')).toBeVisible({ timeout: 60_000 });
        await expect(rowA).toBeVisible();

        await rowA.click();
        await expect(page).toHaveURL(new RegExp(`[?&]draftId=${draftA.draftId}(?:&|$)`), { timeout: 60_000 });
        await page.getByTestId('new-session-draft-start-another').click();
        await expect(page.getByTestId('new-session-composer-input')).toBeVisible({ timeout: 60_000 });
        const draftBId = await expect.poll(
            () => new URL(page.url()).searchParams.get('draftId'),
            { timeout: 60_000 },
        ).toMatch(DRAFT_ID_PATTERN).then(() => new URL(page.url()).searchParams.get('draftId'));
        if (!draftBId) throw new Error('fresh New session action did not establish a draftId');
        expect(draftBId).not.toBe(draftA.draftId);
        await fillAndFlushDraft(page, page.getByTestId('new-session-composer-input'), draftBText);

        await gotoDomContentLoadedWithRetries(page, `${uiBaseUrl}/?happier_hmr=0`, 120_000);
        await expect(page.getByTestId(`session-draft-row:new-session:${draftA.draftId}`)).toBeVisible({ timeout: 60_000 });
        await expect(page.getByTestId(`session-draft-row:new-session:${draftBId}`)).toBeVisible();

        await rowA.click();
        await expect(page).toHaveURL(new RegExp(`[?&]draftId=${draftA.draftId}(?:&|$)`), { timeout: 60_000 });
        await expect(page.getByTestId('new-session-composer-input')).toHaveValue(draftAText, { timeout: 60_000 });
    });

    test('projects an existing-session draft and preserves edits made while the captured send is in flight', async ({ page }) => {
        test.setTimeout(360_000);
        if (!uiBaseUrl || !sessionA) throw new Error('missing existing-session fixtures');

        const submitted = `captured send ${run.runId}`;
        const newer = `newer edit during send ${run.runId}`;
        const composer = await openSession({ page, uiBaseUrl, session: sessionA });
        await fillAndFlushDraft(page, composer, submitted);

        await gotoDomContentLoadedWithRetries(page, `${uiBaseUrl}/?happier_hmr=0`, 120_000);
        await expect(page.getByTestId(`session-list-draft-indicator:${sessionA.id}`)).toBeVisible({ timeout: 60_000 });

        const reopened = await openSession({ page, uiBaseUrl, session: sessionA });
        await expect(reopened).toHaveValue(submitted);
        const send = page.getByTestId('session-composer-send');
        await expect(send).toBeEnabled({ timeout: 30_000 });

        let releaseResponse!: () => void;
        const mayRespond = new Promise<void>((resolve) => { releaseResponse = resolve; });
        let didIntercept = false;
        await page.route(`**/v2/sessions/${sessionA.id}/messages`, async (route) => {
            didIntercept = true;
            const response = await route.fetch();
            await mayRespond;
            await route.fulfill({ response });
        });
        await send.click();
        await expect.poll(() => didIntercept, { timeout: 30_000 }).toBe(true);
        await reopened.fill(newer);
        releaseResponse();
        await expect(reopened).toHaveValue(newer, { timeout: 60_000 });
        await page.unroute(`**/v2/sessions/${sessionA.id}/messages`);
    });

    test('converges an existing-session clear across two contexts without lifecycle resurrection', async ({ page, browser }) => {
        test.setTimeout(360_000);
        if (!server || !token || !uiBaseUrl || !sessionB) throw new Error('missing existing-session draft fixtures');

        const seed = `existing-session shared draft ${run.runId}`;
        const firstComposer = await openSession({ page, uiBaseUrl, session: sessionB });
        await fillAndFlushDraft(page, firstComposer, seed);
        const second = await openSecondSessionContext({ browser, uiBaseUrl, session: sessionB });

        try {
            await expect(second.composer).toHaveValue(seed, { timeout: 60_000 });
            await fillAndFlushDraft(second.page, second.composer, '');
            await expect(firstComposer).toHaveValue('', { timeout: 60_000 });

            await page.evaluate(() => window.dispatchEvent(new Event('blur')));
            await expect.poll(async () => (await readDraft({
                baseUrl: server!.baseUrl,
                token: token!,
                address: { kind: 'session', sessionId: sessionB!.id },
            })).status, { timeout: 60_000 }).toBe('deleted');
            await expect(firstComposer).toHaveValue('');
        } finally {
            await second.context.close();
        }
    });

    test('rebases distinct fields, exposes same-field conflict, and does not resurrect a deleted draft across two contexts', async ({ page, browser }) => {
        test.setTimeout(420_000);
        if (!server || !token || !uiBaseUrl) throw new Error('missing synchronized draft fixtures');

        const seed = `two-context base ${run.runId}`;
        const clientA = await openNewSessionDraft({ page, uiBaseUrl });
        await fillAndFlushDraft(page, clientA.composer, seed);
        const clientB = await openSecondContext({ browser, uiBaseUrl, draftId: clientA.draftId });
        try {
            await expect(clientB.composer).toHaveValue(seed, { timeout: 60_000 });

            await clientB.context.setOffline(true);
            await clientB.composer.fill(`offline distinct text ${run.runId}`);
            await clientB.composer.blur();
            await waitForDraftMutation(page, () => selectPermissionMode(page, 'yolo'));
            await clientB.context.setOffline(false);

            await expect.poll(async () => {
                const document = requirePlainDraftDocument(await readDraft({
                    baseUrl: server!.baseUrl,
                    token: token!,
                    address: { kind: 'newSession', draftId: clientA.draftId },
                }));
                return {
                    text: document.composer.text.value,
                    permissionMode: document.target.authoring?.permissionMode?.value,
                };
            }, { timeout: 90_000 }).toEqual({
                text: `offline distinct text ${run.runId}`,
                permissionMode: 'yolo',
            });
            await expect(clientA.composer).toHaveValue(`offline distinct text ${run.runId}`, { timeout: 60_000 });
            await expect(clientB.composer).toHaveValue(`offline distinct text ${run.runId}`, { timeout: 60_000 });

            await clientB.context.setOffline(true);
            await clientB.composer.fill(`client B conflict ${run.runId}`);
            await clientB.composer.blur();
            await fillAndFlushDraft(page, clientA.composer, `client A conflict ${run.runId}`);
            await clientB.context.setOffline(false);

            const conflict = clientB.page.getByTestId('session-draft-conflict:composer.text');
            await expect(conflict).toBeVisible({ timeout: 90_000 });
            await clientB.page.getByTestId('session-draft-conflict-action:composer.text:use-synced').click();
            await expect(clientB.composer).toHaveValue(`client A conflict ${run.runId}`, { timeout: 60_000 });

            await clientB.context.setOffline(true);
            await clientB.composer.fill(`stale edit must not resurrect ${run.runId}`);
            await clientB.composer.blur();
            await gotoDomContentLoadedWithRetries(page, `${uiBaseUrl}/?happier_hmr=0`, 120_000);
            await page.getByTestId(`session-draft-menu:new-session:${clientA.draftId}`).click();
            await page.getByTestId(`session-draft-delete:new-session:${clientA.draftId}`).click();
            await expect(page.getByTestId('web-modal-confirm')).toBeVisible({ timeout: 30_000 });
            await page.getByTestId('web-modal-confirm').click();
            await expect(page.getByTestId(`session-draft-row:new-session:${clientA.draftId}`)).toHaveCount(0, { timeout: 60_000 });
            const deleted = await readDraft({
                baseUrl: server.baseUrl,
                token,
                address: { kind: 'newSession', draftId: clientA.draftId },
            });
            expect(deleted.status).toBe('deleted');
            const tombstoneRevision = deleted.record?.revision;

            await clientB.context.setOffline(false);
            await expect.poll(async () => (await readDraft({
                baseUrl: server!.baseUrl,
                token: token!,
                address: { kind: 'newSession', draftId: clientA.draftId },
            })).record?.revision, { timeout: 60_000 }).toBe(tombstoneRevision);
        } finally {
            await clientB.context.close();
        }
    });

    test('keeps queued Composer media through a rejected PATCH and a text edit, then removes it', async ({ page }) => {
        test.setTimeout(360_000);
        if (!server || !token || !uiBaseUrl) throw new Error('missing Pending edit fixtures');

        // Keep this Session detached from a runner so the queued row stays editable
        // throughout the browser journey. The fixture represents already accepted media.
        const session = await createPlainSession({ baseUrl: server.baseUrl, token, title: 'Queued Composer media' });
        const localId = randomUUID();
        const instanceId = 'retained-image';
        const mediaId = 'stored-image';
        const pendingUrl = `${server.baseUrl}/v2/sessions/${session.id}/pending`;
        const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
        const text = 'Queued with an image';
        const metadata = {
            happierStructuredInputV1: { v: 1, composerAttachments: [{
                v: 1, instanceId, attachment: { pluginId: 'fixture.pending-media', localId: 'image' },
                key: 'queued-image', value: { label: 'Queued image' },
                presentation: { label: 'Queued image', typeLabel: 'Image' },
                content: { kind: 'sessionMedia', mediaId },
            }] },
            happier: { kind: 'session_media.v1', payload: { media: [{
                id: mediaId, role: 'input', category: 'attachment', mediaKind: 'image', mimeType: 'image/png',
                name: 'queued.png', path: '.happier/session-media/messages/queued.png', sizeBytes: 42,
                sha256: 'a'.repeat(64), origin: { source: 'user-upload' },
            }] } },
        };
        const enqueue = await fetchJson(pendingUrl, {
            method: 'POST', headers,
            body: JSON.stringify({ localId, messageRole: 'user', content: {
                t: 'plain', v: { role: 'user', content: { type: 'text', text }, meta: metadata },
            } }),
        });
        expect(enqueue.status).toBe(200);
        async function readPendingRows() {
            const response = await fetchJson<{ pending: readonly {
                localId: string;
                content: { t: 'plain'; v: { content: { text: string }; meta?: Record<string, unknown> } };
            }[] }>(pendingUrl, { headers });
            expect(response.status).toBe(200);
            return response.data.pending;
        }

        const composer = await openSession({ page, uiBaseUrl, session });
        const draft = 'A separate Session draft';
        await fillAndFlushDraft(page, composer, draft);
        const edit = page.getByTestId(`pendingMessages.edit:${localId}`);
        await edit.click();
        await expect(composer).toHaveValue(text);

        const patchPath = `/v2/sessions/${session.id}/pending/${localId}`;
        const patchUrl = `**${patchPath}`;
        const submit = page.getByTestId('session-composer-send');
        const editedText = 'Changed text with the same image';
        await composer.fill(editedText);
        await page.route(patchUrl, async route => {
            if (route.request().method() !== 'PATCH') {
                await route.continue();
                return;
            }
            const origin = await route.request().headerValue('origin');
            await route.fulfill({
                status: 409,
                headers: origin ? { 'access-control-allow-origin': origin, 'access-control-allow-credentials': 'true' } : {},
                json: { error: 'pending-mutation-conflict' },
            });
        });
        const rejected = page.waitForResponse(response =>
            new URL(response.url()).pathname === patchPath && response.request().method() === 'PATCH');
        await submit.click();
        expect((await rejected).status()).toBe(409);
        await expect(composer).toHaveValue(editedText);
        expect(await readPendingRows()).toMatchObject([{ localId, content: { t: 'plain', v: {
            content: { text }, meta: metadata,
        } } }]);
        await page.getByRole('button', { name: 'OK', exact: true }).click();
        await page.unroute(patchUrl);

        const accepted = page.waitForResponse(response =>
            new URL(response.url()).pathname === patchPath && response.request().method() === 'PATCH');
        await submit.click();
        expect((await accepted).ok()).toBe(true);
        await expect(composer).toHaveValue(draft);
        expect(await readPendingRows()).toMatchObject([{ localId, content: { t: 'plain', v: {
            content: { text: editedText }, meta: metadata,
        } } }]);

        await edit.click();
        await page.getByRole('button', { name: 'Remove Image: Queued image', exact: true }).click();
        const removed = page.waitForResponse(response =>
            new URL(response.url()).pathname === patchPath && response.request().method() === 'PATCH');
        await submit.click();
        const removedResponse = await removed;
        expect(removedResponse.ok()).toBe(true);
        const successor = requireString((await removedResponse.json()).localId, 'Pending successor local id');
        expect(successor).not.toBe(localId);
        const rows = await readPendingRows();
        expect(rows).toMatchObject([{ localId: successor, content: { t: 'plain', v: {
            content: { text: editedText },
        } } }]);
        const successorMeta = rows[0]?.content.v.meta ?? {};
        expect(successorMeta).not.toHaveProperty('happier');
        expect(successorMeta).not.toHaveProperty('happierMedia');
        expect(successorMeta).not.toHaveProperty('happierStructuredInputV1.composerAttachments');
        await expect(composer).toHaveValue(draft);
    });

    test('preserves mounted Composer media custody across a rejected edit and accepted successors on a live daemon', async ({ page }) => {
        test.setTimeout(900_000);
        if (!server || !token || !uiBaseUrl) throw new Error('missing Pending edit fixtures');
        const { baseUrl } = server;
        const pluginId = `qa.pending-custody.${randomUUID()}`;
        const pluginRoot = join(suiteDir, 'pending-custody-plugin');
        const workspace = join(suiteDir, 'pending-custody-workspace');
        await mkdir(workspace, { recursive: true });
        await buildCurrentManagedStackNativePublicSource({ root: pluginRoot, pluginId, revision: 'v1' });
        daemon ??= await authenticateAndStartDaemon({
            page, testDir: suiteDir, cliHomeDir, serverUrl: baseUrl, uiBaseUrl, createAccount: false,
        });
        await applyTrustedLocalPluginFixture({
            daemonPort: daemon.state.httpPort,
            controlToken: daemon.state.controlToken,
            pluginRoot, pluginId, interactionId: pluginId,
        });
        const sessionId = await spawnSessionFromDaemon({
            daemon, directory: workspace,
            request: { backendTarget: { kind: 'agent', identity: { pluginId, localId: 'qa-agent' } } },
        });
        const session = { id: sessionId, title: 'Live Pending media custody' };
        const composer = await openSession({ page, uiBaseUrl, session });
        const draft = 'Separate Session draft';
        await fillAndFlushDraft(page, composer, draft);

        const localId = randomUUID();
        // Keep the queue intact through accepted close, when the mounted editor clears its own hold.
        await expect(async () => {
            const row = await fetchSessionV2(baseUrl, token, sessionId);
            const owner = SessionOwnerMetadataEnvelopeV1Schema.parse(row.ownerMetadata);
            if (owner.t !== 'plain') throw new Error('The custody fixture requires a plaintext Session');
            const now = Date.now();
            const hold = readSessionPendingQueueHoldV1FromMetadata(writeSessionPendingQueueHoldV1ToMetadata(owner.v.runtime, {
                holdId: 'e2e-pending-custody', localId, updatedAtMs: now, expiresAtMs: now + SESSION_PENDING_QUEUE_HOLD_MAX_TTL_MS,
            }));
            if (!hold) throw new Error('fixture Pending hold was not created');
            await patchSessionMetadataEnvelopeTupleV1({
                baseUrl, token, sessionId,
                patch: {
                    mode: 'owner', metadataLayoutVersion: 1,
                    expectedOwnerMetadata: owner,
                    ownerMetadata: createPlainSessionOwnerMetadataEnvelopeV1({
                        ...owner.v, runtime: { ...owner.v.runtime, sessionPendingQueueHoldV1: hold },
                    }),
                    sharedMetadata: { ciphertext: row.metadata, expectedVersion: row.metadataVersion },
                    agentState: { ciphertext: row.agentState, expectedVersion: row.agentStateVersion },
                },
            });
        }).toPass({ timeout: 30_000 });
        const pendingPath = `/v2/sessions/${sessionId}/pending`;
        const pendingUrl = `${baseUrl}${pendingPath}`;
        const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
        const originalText = 'Original queued text';
        expect((await fetchJson(pendingUrl, {
            method: 'POST', headers, body: JSON.stringify({ localId, messageRole: 'user',
                content: { t: 'plain', v: { role: 'user', content: { type: 'text', text: originalText } } },
            }),
        })).status).toBe(200);

        async function readPendingRows() {
            const response = await fetchJson<{ pending: readonly {
                localId: string;
                content: { t: 'plain'; v: { content: { text: string }; meta?: {
                    happierStructuredInputV1?: { composerAttachments?: readonly {
                        content?: { kind: string; mediaId: string };
                    }[] };
                    happier?: { kind: string; payload: { media: readonly { id: string; path: string }[] } };
                } } };
            }[] }>(pendingUrl, { headers });
            expect(response.status).toBe(200);
            return response.data.pending;
        }
        function missingStageFile(error: NodeJS.ErrnoException): null {
            if (error.code === 'ENOENT') return null;
            throw error;
        }

        async function readStages() {
            // Read the real daemon's transfer stage manifests. The fixture daemon has a private Home.
            const paths = (await readdir(cliHomeDir, { recursive: true }))
                .filter(path => /(^|[/\\])composer-media-stages[/\\]completed[/\\][^/\\]+[/\\]manifest\.json$/u.test(path));
            const stages = await Promise.all(paths.map(async path => {
                const manifestBytes = await readFile(join(cliHomeDir, path), 'utf8').catch(missingStageFile);
                if (manifestBytes === null) return null;
                const manifest = JSON.parse(manifestBytes) as {
                    handle: { id: string; name: string; owner: { pluginId: string } };
                    custody?: string;
                };
                if (manifest.handle.owner.pluginId !== pluginId) return null;
                const claimBytes = await readFile(join(cliHomeDir, dirname(path), 'claim.json'), 'utf8')
                    .catch(missingStageFile);
                const claimant = claimBytes === null ? null : JSON.parse(claimBytes) as {
                    composer: { kind: string; sessionId: string; localId?: string };
                    attachmentInstanceId: string;
                };
                return { ...manifest, claimant };
            }));
            return stages.filter(stage => stage !== null);
        }
        const send = page.getByTestId('session-composer-send');
        const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNgYGD4DwABBAEAX+XDSwAAAABJRU5ErkJggg==', 'base64');
        async function pickImage(name: string) {
            const chooser = page.waitForEvent('filechooser', { timeout: 60_000 });
            await page.getByTestId('qa-pending-composer-pick-image').click({ timeout: 60_000 });
            await (await chooser).setFiles({ name, mimeType: 'image/png', buffer: png });
            await expect(page.getByText(name, { exact: true })).toBeVisible({ timeout: 30_000 });
            const stages = await readStages();
            const stage = stages.find(entry => entry.handle.name === name);
            if (!stage) throw new Error(`No stage for ${name}`);
            return stage;
        }
        const waitForPatch = (id: string) => page.waitForResponse(response =>
            new URL(response.url()).pathname === `${pendingPath}/${id}` && response.request().method() === 'PATCH');
        async function acceptedId(id: string) {
            const response = waitForPatch(id);
            await send.click();
            const accepted = await response;
            expect(accepted.ok()).toBe(true);
            return requireString((await accepted.json()).localId, 'Pending successor local id');
        }
        async function readOnlyRow(id: string, text: string) {
            const rows = await readPendingRows();
            expect(rows).toMatchObject([{ localId: id, content: { t: 'plain', v: { content: { text } } } }]);
            return rows[0]!.content.v.meta;
        }

        await page.getByTestId(`pendingMessages.edit:${localId}`).click();
        const original = await pickImage('first-custody.png');
        expect(original.claimant?.composer).toEqual({ kind: 'pendingMessage', sessionId, localId });
        const firstText = 'First media edit';
        await composer.fill(firstText);
        const firstPatchUrl = `**${pendingPath}/${localId}`;
        const observedForks: string[] = [];
        await page.route(firstPatchUrl, async route => {
            if (route.request().method() !== 'PATCH') return await route.continue();
            const stages = await readStages();
            observedForks.push(...stages.flatMap(stage => stage.custody === 'submission' ? [stage.handle.id] : []));
            const origin = await route.request().headerValue('origin');
            await route.fulfill({
                status: 409,
                headers: origin ? { 'access-control-allow-origin': origin, 'access-control-allow-credentials': 'true' } : {},
                json: { error: 'pending-mutation-conflict' },
            });
        });
        const rejected = waitForPatch(localId);
        await send.click();
        expect((await rejected).status()).toBe(409);
        await page.getByRole('button', { name: 'OK', exact: true }).click();
        expect(observedForks).toHaveLength(1);
        expect(observedForks[0]).not.toBe(original.handle.id);
        expect(await readStages()).toEqual([original]);
        await readOnlyRow(localId, originalText);
        await expect(composer).toHaveValue(firstText);
        await page.unroute(firstPatchUrl);

        const newerText = 'Text typed while the media edit PATCH was in flight';
        await page.route(firstPatchUrl, async route => {
            if (route.request().method() !== 'PATCH') return await route.continue();
            const stages = await readStages();
            expect(stages).toContainEqual(original);
            expect(stages.filter(stage => stage.custody === 'submission')).toHaveLength(1);
            // Change the mounted document after preparation and before the Home responds.
            await composer.fill(newerText);
            await route.continue();
        });
        const successor = await acceptedId(localId);
        expect(successor).not.toBe(localId);
        await page.unroute(firstPatchUrl);
        await expect(composer).toHaveValue(newerText);
        await expect.poll(readStages, { timeout: 30_000 }).toEqual([]);
        const acceptedMedia = await readOnlyRow(successor, firstText);
        expect(acceptedMedia?.happierStructuredInputV1?.composerAttachments).toHaveLength(1);
        const media = acceptedMedia?.happier?.payload.media[0];
        expect(acceptedMedia?.happierStructuredInputV1?.composerAttachments?.[0]?.content)
            .toEqual({ kind: 'sessionMedia', mediaId: media?.id });
        expect(await readFile(join(workspace, requireString(media?.path, 'admitted media path')))).toEqual(png);

        const textSuccessor = await acceptedId(successor);
        expect(textSuccessor).not.toBe(successor);
        await expect(composer).toHaveValue(draft);
        const retainedMedia = await readOnlyRow(textSuccessor, newerText);
        expect(retainedMedia?.happierStructuredInputV1?.composerAttachments)
            .toEqual(acceptedMedia?.happierStructuredInputV1?.composerAttachments);
        expect(retainedMedia?.happier).toEqual(acceptedMedia?.happier);
        expect(await readStages()).toEqual([]);

        await page.getByTestId(`pendingMessages.edit:${textSuccessor}`).click();
        const closingStage = await pickImage('closing-custody.png');
        expect(closingStage.claimant?.composer).toEqual({ kind: 'pendingMessage', sessionId, localId: textSuccessor });
        const closingPatchUrl = `**${pendingPath}/${textSuccessor}`;
        let closingStages: Awaited<ReturnType<typeof readStages>> | undefined;
        await page.route(closingPatchUrl, async route => {
            if (route.request().method() !== 'PATCH') return await route.continue();
            closingStages = await readStages();
            await route.continue();
        });
        const finalId = await acceptedId(textSuccessor);
        await page.unroute(closingPatchUrl);
        expect(finalId).not.toBe(textSuccessor);
        expect(closingStages).toHaveLength(2);
        expect(closingStages).toContainEqual(closingStage);
        const closingFork = closingStages?.find(stage => stage.custody === 'submission');
        expect(closingFork?.handle.id).toEqual(expect.any(String));
        expect(closingFork?.handle.id).not.toBe(closingStage.handle.id);
        expect(closingFork?.claimant).toEqual({
            composer: { kind: 'session', sessionId },
            attachmentInstanceId: closingStage.claimant?.attachmentInstanceId,
        });
        await expect(composer).toHaveValue(draft);
        await expect.poll(readStages, { timeout: 30_000 }).toEqual([]);
        const final = await readOnlyRow(finalId, newerText);
        expect(final?.happierStructuredInputV1?.composerAttachments).toHaveLength(2);
    });

    test('cycles only current-session user messages with repeated ArrowUp in per-session history scope', async ({ page }) => {
        test.setTimeout(300_000);
        if (!uiBaseUrl || !sessionA || !sessionB) throw new Error('missing composer history fixtures');

        const composerA = await openSession({ page, uiBaseUrl, session: sessionA });
        await composerA.fill('');
        await composerA.click();

        await composerA.press('ArrowUp');
        await expect(composerA).toHaveValue('newer session A user prompt', { timeout: 30_000 });

        await composerA.press('ArrowUp');
        await expect(composerA).toHaveValue('older session A user prompt', { timeout: 30_000 });

        await composerA.press('ArrowDown');
        await expect(composerA).toHaveValue('newer session A user prompt', { timeout: 30_000 });

        await composerA.press('ArrowDown');
        await expect(composerA).toHaveValue('', { timeout: 30_000 });

        const composerB = await openSession({ page, uiBaseUrl, session: sessionB });
        await composerB.fill('');
        await composerB.click();
        await composerB.press('ArrowUp');
        await expect(composerB).toHaveValue('session B user prompt must stay isolated', { timeout: 30_000 });
        await expect(composerB).not.toHaveValue('newer session A user prompt');
    });
});
