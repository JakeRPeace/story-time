import { createClient } from 'npm:@supabase/supabase-js@2.118.0';
import {
  corsHeaders,
  DEFAULT_SUPABASE_FETCH_TIMEOUT_MS,
  fetchWithTimeout,
  parseAllowedOrigins,
  resolveAllowedOrigin,
} from '../_shared/http.ts';

type PreviewEnv = {
  SUPABASE_URL?: string;
  SUPABASE_SERVICE_ROLE_KEY?: string;
  READER_INVITATION_ALLOWED_ORIGIN?: string;
};

const tokenPattern = /^[0-9a-f]{64}$/;

/** Public, read-only check for a fragment token. No invitation or child details are returned. */
export function createReaderInvitationPreviewHandler(env: PreviewEnv, fetcher: typeof fetch = fetch) {
  return async (request: Request): Promise<Response> => {
    const origin = request.headers.get('origin');
    const allowedOrigins = parseAllowedOrigins(env.READER_INVITATION_ALLOWED_ORIGIN);
    const matchedOrigin = resolveAllowedOrigin(origin, allowedOrigins);
    const headers = corsHeaders(matchedOrigin);
    const reply = (status: number, body: object) => new Response(JSON.stringify(body), { status, headers });
    if (origin && !matchedOrigin) return reply(403, { valid: false });
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers });
    if (request.method !== 'POST') return reply(405, { valid: false });
    if (!env.SUPABASE_URL || !env.SUPABASE_SERVICE_ROLE_KEY) {
      return reply(503, { valid: false, unavailable: true });
    }

    let token = '';
    try {
      const raw = await request.text();
      if (raw.length > 2000) return reply(200, { valid: false });
      const body = JSON.parse(raw) as { token?: unknown };
      token = typeof body.token === 'string' ? body.token : '';
    } catch {
      return reply(200, { valid: false });
    }
    if (!tokenPattern.test(token)) return reply(200, { valid: false });

    try {
      const timedFetch: typeof fetch = (input, init) =>
        fetchWithTimeout(fetcher, input, init, DEFAULT_SUPABASE_FETCH_TIMEOUT_MS);
      const service = createClient(env.SUPABASE_URL, env.SUPABASE_SERVICE_ROLE_KEY, { global: { fetch: timedFetch } });
      const tokenHash = await hashToken(token);
      const { data, error } = await service.rpc('preview_reader_invitation', { target_token_hash: tokenHash });
      if (error) return reply(503, { valid: false, unavailable: true });
      const row = Array.isArray(data) ? data[0] : undefined;
      if (!row || (row.delivery_mode !== 'link' && row.delivery_mode !== 'email')) return reply(200, { valid: false });
      return reply(200, {
        valid: true,
        deliveryMode: row.delivery_mode,
        ...(row.invited_role === 'parent' ? { invitedRole: 'parent' } : {}),
      });
    } catch {
      return reply(503, { valid: false, unavailable: true });
    }
  };
}

async function hashToken(token: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(token));
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}
