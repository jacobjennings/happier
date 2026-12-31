import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createHomeGovernanceHarness, installHomeGovernanceBoundaries } from '@/dev/testkit/harness/homeGovernanceHarness';
import { standardCleanup } from '@/dev/testkit/cleanup/standardCleanup';
import { loadSyncSingletonForTests } from '@/dev/testkit/harness/syncSingletonLoader';

vi.mock('react-native', async () => {
  const { createReactNativeWebMock } = await import('@/dev/testkit/mocks/reactNative');
  return createReactNativeWebMock({ Platform: { OS: 'web' },
    Linking: { openURL: async () => { throw new Error('No native opener in this web client'); } } });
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
    vi.stubGlobal('open', opened);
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
  });

  it('returns the typed unavailable result when the platform opener cannot open', async () => {
    const serverId = await homes.addHome({ name: 'Links', serverUrl: 'https://links.test', accountId: 'alice' });
    opened.mockImplementationOnce(() => { throw new Error('Unavailable'); });
    expect(await createDefaultActionExecutor().execute('links.openExternal',
      { url: 'https://example.test/docs' }, { surface: 'ui', serverId }))
      .toMatchObject({ ok: false, errorCode: 'external_link_unavailable' });
  });

});
