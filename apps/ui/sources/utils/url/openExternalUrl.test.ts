import { afterEach, describe, expect, it, vi } from 'vitest';

const openUrlSpy = vi.fn(async (_url: string) => {});
const tauriInvokeSpy = vi.fn(async (_command: string, _args?: Record<string, unknown>) => {});
const tauriState = vi.hoisted(() => ({ host: null as 'tauri' | 'electron' | null }));

vi.mock('@/utils/platform/desktopHost', () => ({
  desktopHostKind: () => tauriState.host,
  invokeDesktopHost: (...args: [string, Record<string, unknown>?]) => tauriInvokeSpy(...args),
}));

vi.mock('react-native', async () => {
    const { createReactNativeWebMock } = await import('@/dev/testkit/mocks/reactNative');
    return createReactNativeWebMock(
        {
                    Platform: {
                        OS: 'ios',
                    },
                    Linking: {
                        openURL: openUrlSpy,
                    },
                }
    );
});

describe('openExternalUrl', () => {
  afterEach(() => {
    tauriState.host = null;
    vi.unstubAllGlobals();
  });

  it('opens web links with the system browser on Tauri desktop', async () => {
    tauriState.host = 'tauri';
    tauriInvokeSpy.mockClear();
    const { openExternalUrl } = await import('./openExternalUrl');
    await expect(openExternalUrl('https://example.com', { platformOS: 'web' })).resolves.toBe(true);
    expect(tauriInvokeSpy).toHaveBeenCalledWith('plugin:opener|open_url', { url: 'https://example.com' });
  });

  it('reports a desktop opener failure instead of falling back to the webview', async () => {
    tauriState.host = 'tauri';
    tauriInvokeSpy.mockImplementationOnce(async () => { throw new Error('opener unavailable'); });
    const report = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { openExternalUrl } = await import('./openExternalUrl');
    try {
      await expect(openExternalUrl('https://example.com', { platformOS: 'web' })).resolves.toBe(false);
      expect(report).toHaveBeenCalledOnce();
    } finally {
      report.mockRestore();
    }
  });

  it('uses Linking.openURL on native', async () => {
    openUrlSpy.mockClear();
    const { openExternalUrl } = await import('./openExternalUrl');
    await expect(openExternalUrl('https://example.com')).resolves.toBe(true);
    expect(openUrlSpy).toHaveBeenCalledWith('https://example.com');
  });

  it('uses window.open on web when available with active user activation', async () => {
    openUrlSpy.mockClear();
    const { openExternalUrl } = await import('./openExternalUrl');
    const openSpy = vi.fn(() => null);
    vi.stubGlobal('open', openSpy);
    vi.stubGlobal('navigator', { userActivation: { isActive: true } });
    await expect(openExternalUrl('https://example.com', { platformOS: 'web' })).resolves.toBe(true);
    expect(openSpy).toHaveBeenCalledExactlyOnceWith('https://example.com', '_blank', 'noopener,noreferrer');
    expect(openUrlSpy).not.toHaveBeenCalled();
  });

  it('refuses web opening without calling window.open or Linking.openURL when browser user activation is false', async () => {
    openUrlSpy.mockClear();
    const { openExternalUrl } = await import('./openExternalUrl');
    const openSpy = vi.fn(() => null);
    vi.stubGlobal('open', openSpy);
    vi.stubGlobal('navigator', { userActivation: { isActive: false } });
    await expect(openExternalUrl('https://example.com', { platformOS: 'web' })).resolves.toBe(false);
    expect(openSpy).not.toHaveBeenCalled();
    expect(openUrlSpy).not.toHaveBeenCalled();
  });

  it('returns false on web without falling back to Linking.openURL when window.open is missing or throws', async () => {
    openUrlSpy.mockClear();
    const { openExternalUrl } = await import('./openExternalUrl');
    vi.stubGlobal('navigator', { userActivation: { isActive: true } });
    vi.stubGlobal('open', undefined);
    await expect(openExternalUrl('https://example.com', { platformOS: 'web' })).resolves.toBe(false);
    expect(openUrlSpy).not.toHaveBeenCalled();

    const throwingOpen = vi.fn(() => { throw new Error('blocked'); });
    vi.stubGlobal('open', throwingOpen);
    await expect(openExternalUrl('https://example.com', { platformOS: 'web' })).resolves.toBe(false);
    expect(throwingOpen).toHaveBeenCalledOnce();
    expect(openUrlSpy).not.toHaveBeenCalled();
  });

  it('refuses unsafe schemes without invoking any opener', async () => {
    openUrlSpy.mockClear();
    const { openExternalUrl } = await import('./openExternalUrl');
    const openSpy = vi.fn(() => null);
    vi.stubGlobal('open', openSpy);
    vi.stubGlobal('navigator', { userActivation: { isActive: true } });
    await expect(openExternalUrl('javascript:alert(1)', { platformOS: 'web' })).resolves.toBe(false);
    await expect(openExternalUrl('file:///etc/passwd', { platformOS: 'web' })).resolves.toBe(false);
    expect(openSpy).not.toHaveBeenCalled();
    expect(openUrlSpy).not.toHaveBeenCalled();
  });

  it('keeps Electron on its existing window.open path', async () => {
    tauriState.host = 'electron';
    tauriInvokeSpy.mockClear();
    openUrlSpy.mockClear();
    const { openExternalUrl } = await import('./openExternalUrl');
    const openSpy = vi.fn(() => null);
    vi.stubGlobal('open', openSpy);
    vi.stubGlobal('navigator', { userActivation: { isActive: false } });
    await expect(openExternalUrl('https://example.com', { platformOS: 'web' })).resolves.toBe(true);
    expect(openSpy).toHaveBeenCalledExactlyOnceWith('https://example.com', '_blank', 'noopener,noreferrer');
    expect(tauriInvokeSpy).not.toHaveBeenCalled();
    expect(openUrlSpy).not.toHaveBeenCalled();
  });
});
