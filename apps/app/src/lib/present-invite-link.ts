import { APP_NAME } from '@/constants/brand';

export type InviteShareOutcome = 'shared' | 'copied' | 'dismissed';

type SharePayload = { title: string; text: string; url: string };

/** Share a minted invite link, copy it on the web when sharing is unavailable, or report a dismissal. */
export async function presentInviteLink(
  url: string,
  text: string,
  deps: {
    platform: string;
    webShare?: (payload: SharePayload) => Promise<void>;
    webCopy?: (url: string) => Promise<void>;
    nativeShare?: (message: string) => Promise<{ action?: string; activityType?: string | null }>;
    sharedAction: string;
    androidCanDetectDismissal?: boolean;
  },
): Promise<InviteShareOutcome> {
  if (deps.platform === 'web') {
    if (deps.webShare) {
      try {
        await deps.webShare({ title: APP_NAME, text, url });
        return 'shared';
      } catch (cause) {
        if (cause instanceof Error && cause.name === 'AbortError') return 'dismissed';
      }
    }
    if (deps.webCopy) {
      await deps.webCopy(url);
      return 'copied';
    }
    return 'dismissed';
  }
  const result = await deps.nativeShare?.(`${text}\n${url}`);
  // When Android InviteShare is present, only a chosen target or copy keeps the invite.
  // When plain Share.share is used as a fallback, Android cannot report dismissal, so
  // keep the link rather than silently revoking a link the Parent already sent.
  if (deps.platform === 'android') {
    if (result?.action !== deps.sharedAction) return 'dismissed';
    if (result.activityType === 'copied') return 'copied';
    if (result.activityType) return 'shared';
    return deps.androidCanDetectDismissal ? 'dismissed' : 'shared';
  }
  return result?.action === deps.sharedAction ? 'shared' : 'dismissed';
}
