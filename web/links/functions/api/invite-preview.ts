interface PreviewEnv {
  READER_INVITATION_PREVIEW_URL?: string;
}

/** Forward a fragment token to the preview function. The token is never copied into a URL. */
export async function onRequestPost({ request, env }: { request: Request; env: PreviewEnv }): Promise<Response> {
  const headers = {
    'content-type': 'application/json',
    'cache-control': 'no-store',
    'referrer-policy': 'no-referrer',
  };
  const invalid = () => new Response(JSON.stringify({ valid: false }), { status: 200, headers });
  const unavailable = () => new Response(JSON.stringify({ valid: false, unavailable: true }), { status: 503, headers });
  if (!env.READER_INVITATION_PREVIEW_URL) return unavailable();
  let token = '';
  try {
    const raw = await request.text();
    if (raw.length > 2000) return invalid();
    const body = JSON.parse(raw) as { token?: unknown };
    token = typeof body.token === 'string' ? body.token : '';
  } catch {
    return invalid();
  }
  if (!/^[0-9a-f]{64}$/.test(token)) return invalid();
  try {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 8_000);
    let response: Response;
    try {
      response = await fetch(env.READER_INVITATION_PREVIEW_URL, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ token }),
        signal: controller.signal,
      });
    } finally {
      clearTimeout(timeout);
    }
    if (!response.ok) return unavailable();
    const payload = await response.json();
    if (payload?.unavailable === true || typeof payload?.valid !== 'boolean') return unavailable();
    return new Response(JSON.stringify({ valid: payload.valid }), { status: 200, headers });
  } catch {
    return unavailable();
  }
}
