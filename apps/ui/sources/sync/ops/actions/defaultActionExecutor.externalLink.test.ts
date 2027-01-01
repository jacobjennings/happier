import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createHomeGovernanceHarness, installHomeGovernanceBoundaries } from '@/dev/testkit/harness/homeGovernanceHarness';
import { standardCleanup } from '@/dev/testkit/cleanup/standardCleanup';
import { loadSyncSingletonForTests } from '@/dev/testkit/harness/syncSingletonLoader';

const linkingOpenUrl = vi.hoisted(() => vi.fn(async (_url: string) => {}));

vi.mock('react-native', async () => {
  const { createReactNativeWebMock } = await import('@/dev/testkit/mocks/reactNative');
  return createReactNativeWebMock({ Platform: { OS: 'web' },
    Linking: { openURL: linkingOpenUrl } });
});
const homes = createHomeGovernanceHarness();
installHomeGovernanceBoundaries(homes);
await loadSyncSingletonForTests();
const { createDefaultActionExecutor } = await import('./defaultActionExecutor');

describe('external links through the answering client', () => {
  const opened = vi.fn();
  beforeEach(async () => {
    await homes.reset();
    opened.mockReset();
    linkingOpenUrl.mockReset();
    vi.stubGlobal('open', opened);
    vi.stubGlobal('navigator', { userActivation: { isActive: true } });
  });
  afterEach(() => { vi.unstubAllGlobals(); standardCleanup(); });

  it('keeps an acknowledged open when the invocation is cancelled by the platform effect', async () => {
    const serverId = await homes.addHome({ name: 'Links', serverUrl: 'https://links.test', accountId: 'alice' });
    const lifetime = new AbortController();
    opened.mockImplementationOnce(() => { lifetime.abort(); });
    expect(await createDefaultActionExecutor().execute('links.openExternal',
      { url: 'https://example.test/docs' }, { surface: 'ui', serverId, signal: lifetime.signal }))
      .toEqual({ ok: true, result: { status: 'opened' } });
    expect(opened).toHaveBeenCalledExactlyOnceWith('https://example.test/docs', '_blank', 'noopener,noreferrer');
    expect(linkingOpenUrl).not.toHaveBeenCalled();
  });

  it('returns the typed unavailable result when the platform opener cannot open', async () => {
    const serverId = await homes.addHome({ name: 'Links', serverUrl: 'https://links.test', accountId: 'alice' });
    opened.mockImplementationOnce(() => { throw new Error('Unavailable'); });
    expect(await createDefaultActionExecutor().execute('links.openExternal',
      { url: 'https://example.test/docs' }, { surface: 'ui', serverId }))
      .toMatchObject({ ok: false, errorCode: 'external_link_unavailable' });
    expect(linkingOpenUrl).not.toHaveBeenCalled();
  });

  it('returns external_link_unavailable without opening or falling back when browser user activation is false', async () => {
    const serverId = await homes.addHome({ name: 'Links', serverUrl: 'https://links.test', accountId: 'alice' });
    vi.stubGlobal('navigator', { userActivation: { isActive: false } });
    expect(await createDefaultActionExecutor().execute('links.openExternal',
      { url: 'https://example.test/docs' }, { surface: 'ui', serverId }))
      .toMatchObject({ ok: false, errorCode: 'external_link_unavailable' });
    expect(opened).not.toHaveBeenCalled();
    expect(linkingOpenUrl).not.toHaveBeenCalled();
  });

  it('refuses disallowed schemes without calling a browser opener', async () => {
    const serverId = await homes.addHome({ name: 'Links', serverUrl: 'https://links.test', accountId: 'alice' });
    expect(await createDefaultActionExecutor().execute('links.openExternal',
      { url: 'javascript:alert(1)' }, { surface: 'ui', serverId }))
      .toMatchObject({ ok: false, errorCode: 'invalid_parameters' });
    expect(opened).not.toHaveBeenCalled();
    expect(linkingOpenUrl).not.toHaveBeenCalled();
  });

});
