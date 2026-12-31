import { AUTH_CALLBACK_PATH, INVITE_PATH, isAuthCallbackPath, isInvitePath } from '@/auth/auth-redirect';

const TOKEN = /^[0-9a-f]{64}$/;

/** Build an invite URL that keeps the token in the fragment and never in the query or path. */
export function buildInviteLink(redirectUrl: string, token: string, allowedOrigin: string): string {
  if (!TOKEN.test(token)) throw new Error('Invitation token is unavailable');
  const callback = new URL(redirectUrl);
  const origin = new URL(allowedOrigin).origin;
  const isCallback = isAuthCallbackPath(callback.pathname);
  const isInvite = isInvitePath(callback.pathname);
  if (callback.protocol !== 'https:' || (!isCallback && !isInvite) || callback.origin !== origin) {
    throw new Error('Invitation redirect is not configured');
  }
  callback.pathname = isInvite ? INVITE_PATH : AUTH_CALLBACK_PATH;
  if (isInvite) {
    callback.search = '';
  } else {
    callback.searchParams.delete('invitation');
    callback.searchParams.delete('token');
  }
  callback.hash = `token=${token}`;
  const link = callback.toString();
  const parsed = new URL(link);
  if (parsed.searchParams.has('token') || parsed.pathname.includes(token) || !parsed.hash.startsWith('#token=')) {
    throw new Error('Invitation link is unsafe');
  }
  return link;
}

export function readInviteToken(value: string): string | undefined {
  const hash = value.startsWith('#') ? value.slice(1) : value;
  const token = new URLSearchParams(hash).get('token') ?? '';
  return TOKEN.test(token) ? token : undefined;
}
