import { Linking, Platform } from 'react-native';
import { desktopHostKind, invokeDesktopHost } from '@/utils/platform/desktopHost';

function readBrowserUserActivation(): Readonly<{ isActive: boolean }> | null {
  const hostNavigator: unknown = Reflect.get(globalThis, 'navigator');
  if (!hostNavigator || typeof hostNavigator !== 'object') return null;
  const userActivation: unknown = Reflect.get(hostNavigator, 'userActivation');
  if (!userActivation || typeof userActivation !== 'object') return null;
  const isActive: unknown = Reflect.get(userActivation, 'isActive');
  return typeof isActive === 'boolean' ? { isActive } : null;
}

export async function openExternalUrl(
  url: string,
  opts?: Readonly<{ platformOS?: string }>,
): Promise<boolean> {
  const normalized = String(url ?? '').trim();
  if (!/^https?:\/\//i.test(normalized)) return false;

  const platformOS = String(opts?.platformOS ?? Platform.OS ?? '').toLowerCase();
  if (platformOS === 'web') {
    const desktopHost = desktopHostKind();
    if (desktopHost === 'tauri') {
      try {
        await invokeDesktopHost('plugin:opener|open_url', { url: normalized });
        return true;
      } catch {
        console.error('Tauri could not open an external URL');
        return false;
      }
    }
    if (desktopHost !== 'electron') {
      const userActivation = readBrowserUserActivation();
      if (userActivation !== null && !userActivation.isActive) {
        return false;
      }
    }
    try {
      const openFn = (globalThis as unknown as { open?: unknown }).open;
      if (typeof openFn !== 'function') return false;
      Reflect.apply(
        openFn as (url: string, target?: string, features?: string) => unknown,
        globalThis,
        [normalized, '_blank', 'noopener,noreferrer'],
      );
      return true;
    } catch {
      return false;
    }
  }

  try {
    await Linking.openURL(normalized);
    return true;
  } catch {
    return false;
  }
}
