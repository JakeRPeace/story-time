import { requireOptionalNativeModule } from 'expo';
import { Platform } from 'react-native';

type KeepAwakeNativeModule = {
  activate?: (tag: string) => Promise<boolean>;
  deactivate?: (tag: string) => Promise<boolean>;
};

type WebWakeLockSentinel = { release?: () => Promise<void> };

function getNativeKeepAwake(): KeepAwakeNativeModule | null {
  if (Platform.OS === 'web' || typeof requireOptionalNativeModule !== 'function') return null;
  try {
    return requireOptionalNativeModule<KeepAwakeNativeModule>('ExpoKeepAwake');
  } catch {
    return null;
  }
}

const activeTags = new Set<string>();
const webLocks = new Map<string, WebWakeLockSentinel>();
const pendingWebLocks = new Set<string>();

/**
 * OTA-safe screen wake lock using the already-autolinked ExpoKeepAwake native
 * module (no new package.json dependency) with Web Wake Lock fallback.
 */
export function activateKeepAwake(tag: string): void {
  if (activeTags.has(tag)) return;
  activeTags.add(tag);

  const native = getNativeKeepAwake();
  if (native?.activate) {
    void native.activate(tag).catch(() => {
      if (!activeTags.has(tag)) return;
      activeTags.delete(tag);
    });
    return;
  }

  if (Platform.OS === 'web' && typeof navigator !== 'undefined') {
    const wakeLock = (navigator as Navigator & {
      wakeLock?: { request?: (type: 'screen') => Promise<WebWakeLockSentinel> };
    }).wakeLock;
    if (wakeLock?.request && !pendingWebLocks.has(tag)) {
      pendingWebLocks.add(tag);
      void wakeLock.request('screen')
        .then((sentinel) => {
          pendingWebLocks.delete(tag);
          if (!activeTags.has(tag)) {
            void sentinel.release?.().catch(() => {});
            return;
          }
          webLocks.set(tag, sentinel);
        })
        .catch(() => {
          pendingWebLocks.delete(tag);
        });
    }
  }
}

export function deactivateKeepAwake(tag: string): void {
  activeTags.delete(tag);

  const native = getNativeKeepAwake();
  if (native?.deactivate) {
    void native.deactivate(tag).catch(() => {});
  }

  const sentinel = webLocks.get(tag);
  if (sentinel) {
    webLocks.delete(tag);
    void sentinel.release?.().catch(() => {});
  }
}
