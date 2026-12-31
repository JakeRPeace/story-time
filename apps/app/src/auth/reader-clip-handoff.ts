import { requireOptionalNativeModule } from 'expo';
import { Platform } from 'react-native';

import { isAuthCallbackPath, isInvitePath } from '@/auth/auth-redirect';
import {
  getPendingInvitationEpoch,
  loadPendingInvitation,
  savePendingInvitation,
  type PendingInvitationStorage,
} from '@/auth/pending-invitation';

export type AppClipPendingEntry = {
  token: string;
  savedAtMs: number;
};

export type ReaderClipHandoffModule = {
  peekPendingInvitation(): Promise<AppClipPendingEntry | null>;
  acknowledgePendingInvitation(expectedToken: string): Promise<boolean>;
  clearPendingInvitation(): Promise<boolean>;
};

export type AppClipImportOutcome =
  | 'imported'
  | 'resumed'
  | 'empty'
  | 'deferred'
  | 'disabled'
  | 'stale'
  | 'retry'
  | 'unavailable';

const HEX_TOKEN_PATTERN = /^[0-9a-f]{64}$/;

export function getReaderClipHandoffModule(): ReaderClipHandoffModule | null {
  if (Platform.OS !== 'ios' || typeof requireOptionalNativeModule !== 'function') return null;
  return requireOptionalNativeModule<ReaderClipHandoffModule>('ReaderClipHandoff');
}

/** Detect whether a native initial URL already carries an explicit auth or invitation link. */
export function hasExplicitAuthOrInviteUrl(url: string | null | undefined): boolean {
  if (!url) return false;
  try {
    const parsed = new URL(url);
    const pathname = parsed.pathname.replace(/\/+$/, '');
    const isAuthOrInvite = isAuthCallbackPath(pathname) ||
      isInvitePath(pathname) ||
      (parsed.protocol === 'com.alipeace.familystory:' &&
        ((parsed.hostname === 'auth' && pathname === '/callback') ||
          parsed.hostname === 'invite'));
    if (!isAuthOrInvite) return false;
    return Boolean(
      parsed.hash.includes('token=') ||
      parsed.searchParams.has('code') ||
      parsed.searchParams.has('token_hash') ||
      parsed.searchParams.has('type'),
    );
  } catch {
    return false;
  }
}

export async function acknowledgeAppClipInvitation(
  token: string | undefined,
  nativeModule: ReaderClipHandoffModule | null = getReaderClipHandoffModule(),
): Promise<void> {
  if (!token || !HEX_TOKEN_PATTERN.test(token) || !nativeModule) return;
  try {
    await nativeModule.acknowledgePendingInvitation(token);
  } catch {
    // Best-effort cleanup; leaving a matching item is safe because future launches compare against storage.
  }
}

export async function clearAppClipInvitation(
  nativeModule: ReaderClipHandoffModule | null = getReaderClipHandoffModule(),
): Promise<void> {
  if (!nativeModule) return;
  try {
    await nativeModule.clearPendingInvitation();
  } catch {
    // Best-effort cleanup during explicit sign-out.
  }
}

let activeImport: Promise<AppClipImportOutcome> | null = null;

/**
 * Import a pending Reader invitation saved by the iOS App Clip into SecureStore.
 * Must run serialized AFTER startup pending-invitation cleanup.
 *
 * Crash-safety contract:
 * 1. Persist into full-app storage FIRST and verify read-back.
 * 2. Acknowledge (compare-and-delete) the matching Clip Keychain item SECOND.
 * 3. Navigate internally to /auth/callback WITHOUT putting the token in route params.
 *
 * Never overrides an active auth callback, an explicit incoming link, a newer stored
 * pending invitation, a sign-out epoch change, or a disabled Readers feature flag.
 */
export async function importAppClipInvitation(options: {
  readersEnabled: boolean;
  isAuthOrInviteRoute: boolean;
  hasExplicitIncomingLink?: boolean;
  storage: PendingInvitationStorage;
  nativeModule?: ReaderClipHandoffModule | null;
  getEpoch?: () => number;
  now?: () => number;
  onImported: () => void;
}): Promise<AppClipImportOutcome> {
  if (activeImport) return activeImport;

  const run = (async (): Promise<AppClipImportOutcome> => {
    const nativeModule = options.nativeModule !== undefined
      ? options.nativeModule
      : getReaderClipHandoffModule();
    if (!nativeModule) return 'unavailable';
    if (!options.readersEnabled) return 'disabled';
    if (options.isAuthOrInviteRoute || options.hasExplicitIncomingLink) return 'deferred';

    const getEpoch = options.getEpoch ?? getPendingInvitationEpoch;
    const now = options.now ?? Date.now;
    const epoch = getEpoch();

    let entry: AppClipPendingEntry | null;
    try {
      entry = await nativeModule.peekPendingInvitation();
    } catch {
      return 'retry';
    }
    if (epoch !== getEpoch()) return 'stale';
    if (!entry || typeof entry.token !== 'string' || !HEX_TOKEN_PATTERN.test(entry.token)) {
      return 'empty';
    }

    const token = entry.token;
    let existing: string | undefined;
    try {
      existing = await loadPendingInvitation(options.storage, now());
    } catch {
      return 'retry';
    }
    if (epoch !== getEpoch()) return 'stale';

    // Never let a Clip item overwrite a different explicit pending invitation.
    if (existing && existing !== token) return 'deferred';

    const isCrashRecovery = existing === token;
    if (!isCrashRecovery) {
      try {
        await savePendingInvitation(token, options.storage, now(), epoch);
        if (epoch !== getEpoch()) return 'stale';
        const readBack = await loadPendingInvitation(options.storage, now());
        if (readBack !== token) return 'retry';
      } catch {
        // Persist failed: leave the App Clip Keychain item intact for retry.
        return 'retry';
      }
    }

    if (epoch !== getEpoch()) return 'stale';

    // Acknowledge the matching Clip Keychain item only AFTER full-app persistence is verified.
    try {
      await nativeModule.acknowledgePendingInvitation(token);
    } catch {
      // Safe to continue: the token is durably stored in SecureStore and will be re-acknowledged later.
    }

    if (epoch !== getEpoch()) return 'stale';
    options.onImported();
    return isCrashRecovery ? 'resumed' : 'imported';
  })();

  activeImport = run;
  try {
    return await run;
  } finally {
    if (activeImport === run) activeImport = null;
  }
}
