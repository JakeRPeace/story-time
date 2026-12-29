import {
  corsHeaders,
  DEFAULT_SUPABASE_FETCH_TIMEOUT_MS,
  fetchWithTimeout,
  parseAllowedOrigins,
  resolveAllowedOrigin,
} from '../_shared/http.ts';
import type { AccountDeletionEnv } from './env.ts';

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function accountIsInactive(user: { deleted_at?: unknown; banned_until?: unknown }): boolean {
  if (typeof user.deleted_at === 'string' && user.deleted_at.trim()) return true;
  if (typeof user.banned_until !== 'string' || !user.banned_until.trim()) return false;
  const bannedUntil = Date.parse(user.banned_until);
  return Number.isNaN(bannedUntil) || bannedUntil > Date.now();
}

/** Authenticated self-service account deletion (PRD §10.7 / A-05). Logs IDs only. */
export function createAccountDeletionHandler(
  env: AccountDeletionEnv,
  fetcher: typeof fetch = fetch,
) {
  return async (request: Request): Promise<Response> => {
    const origin = request.headers.get('origin');
    const allowedOrigins = parseAllowedOrigins(env.ACCOUNT_DELETION_ALLOWED_ORIGIN || env.MUX_UPLOAD_ALLOWED_ORIGIN);
    const matchedOrigin = resolveAllowedOrigin(origin, allowedOrigins);
    const headers = corsHeaders(matchedOrigin);
    const reply = (status: number, body: object) => new Response(JSON.stringify(body), { status, headers });
    if (origin && !matchedOrigin) return reply(403, { error: 'Account deletion unavailable' });
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers });
    if (request.method !== 'POST') return reply(405, { error: 'Account deletion unavailable' });

    const supabaseUrl = env.SUPABASE_URL;
    const publicKey = env.SUPABASE_PUBLISHABLE_KEY || env.SUPABASE_ANON_KEY;
    const serviceKey = env.SUPABASE_SERVICE_ROLE_KEY;
    if (!supabaseUrl || !publicKey || !serviceKey) {
      return reply(501, { error: 'Account deletion is not configured yet' });
    }
    let baseUrl: URL;
    try {
      baseUrl = new URL(supabaseUrl);
      if (!['https:', 'http:'].includes(baseUrl.protocol)) throw new Error();
    } catch {
      return reply(501, { error: 'Account deletion is not configured yet' });
    }

    const authorization = request.headers.get('authorization') ?? '';
    if (!authorization.startsWith('Bearer ')) return reply(401, { error: 'Sign-in required' });

    let deleteMyStories = false;
    try {
      const raw = await request.text();
      if (raw.trim()) {
        const parsed = JSON.parse(raw) as unknown;
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          return reply(400, { error: 'Account deletion unavailable' });
        }
        const keys = Object.keys(parsed as Record<string, unknown>);
        if (keys.some((k) => k !== 'deleteMyStories')) {
          return reply(400, { error: 'Account deletion unavailable' });
        }
        const flag = (parsed as { deleteMyStories?: unknown }).deleteMyStories;
        if (flag !== undefined && typeof flag !== 'boolean') {
          return reply(400, { error: 'Account deletion unavailable' });
        }
        deleteMyStories = flag === true;
      }
    } catch {
      return reply(400, { error: 'Account deletion unavailable' });
    }

    const timedFetch = (input: string | URL, init?: RequestInit) =>
      fetchWithTimeout(fetcher, input, init, DEFAULT_SUPABASE_FETCH_TIMEOUT_MS);
    try {
      const userResponse = await timedFetch(new URL('/auth/v1/user', baseUrl), {
        headers: { apikey: publicKey, Authorization: authorization },
      });
      if (!userResponse.ok) return reply(401, { error: 'Sign-in required' });
      const user = await userResponse.json() as {
        id?: unknown;
        email_confirmed_at?: unknown;
        deleted_at?: unknown;
        banned_until?: unknown;
      };
      if (typeof user?.id !== 'string' || !uuid.test(user.id) || accountIsInactive(user)) {
        return reply(401, { error: 'Sign-in required' });
      }
      const userId = user.id;
      const serviceHeaders = {
        apikey: serviceKey,
        Authorization: `Bearer ${serviceKey}`,
        'Content-Type': 'application/json',
      };
      const prepareResponse = await timedFetch(new URL('/rest/v1/rpc/prepare_account_deletion', baseUrl), {
        method: 'POST',
        headers: serviceHeaders,
        body: JSON.stringify({ target_user_id: userId, delete_my_stories: deleteMyStories }),
      });
      if (!prepareResponse.ok) return reply(502, { error: 'We couldn’t delete your account. Try again.' });

      const deleteResponse = await timedFetch(new URL(`/auth/v1/admin/users/${encodeURIComponent(userId)}`, baseUrl), {
        method: 'DELETE',
        headers: serviceHeaders,
      });
      if (!deleteResponse.ok && deleteResponse.status !== 404) {
        return reply(502, { error: 'We couldn’t delete your account. Try again.' });
      }
      return reply(200, { deleted: true });
    } catch {
      return reply(502, { error: 'We couldn’t delete your account. Try again.' });
    }
  };
}
