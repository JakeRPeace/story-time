export const DEFAULT_ALLOWED_ORIGIN = 'https://story.peaces.lol';
export const DEFAULT_SUPABASE_FETCH_TIMEOUT_MS = 10_000;
export const DEFAULT_EXTERNAL_FETCH_TIMEOUT_MS = 15_000;

function isLoopbackHostname(hostname: string): boolean {
  return hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '::1' || hostname === '[::1]';
}

export function isLoopbackOrigin(origin: string): boolean {
  try {
    const url = new URL(origin);
    return (url.protocol === 'http:' || url.protocol === 'https:') &&
      isLoopbackHostname(url.hostname) &&
      url.origin === origin;
  } catch {
    return false;
  }
}

export function parseAllowedOrigins(
  value?: string,
  fallback: string = DEFAULT_ALLOWED_ORIGIN,
): string[] {
  if (value === undefined || !value.trim()) return [fallback];
  const origins = new Set<string>();
  for (const rawEntry of value.split(',')) {
    const entry = rawEntry.trim();
    if (!entry || entry.includes('*')) continue;
    try {
      const parsed = new URL(entry);
      const isAllowedScheme = parsed.protocol === 'https:' ||
        (parsed.protocol === 'http:' && (parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1'));
      if (
        isAllowedScheme &&
        parsed.pathname === '/' &&
        !parsed.search &&
        !parsed.hash &&
        !parsed.username &&
        !parsed.password
      ) {
        origins.add(parsed.origin);
      }
    } catch {
      // Skip malformed entries; an all-invalid allowlist fails closed.
    }
  }
  return [...origins];
}

export function resolveAllowedOrigin(
  requestOrigin: string | null,
  allowedOrigins: readonly string[],
  options: { allowLoopback?: boolean } = {},
): string | null {
  if (!requestOrigin) return null;
  if (allowedOrigins.includes(requestOrigin)) return requestOrigin;
  if (options.allowLoopback && isLoopbackOrigin(requestOrigin)) return requestOrigin;
  return null;
}

export function corsHeaders(
  matchedOrigin: string | null,
  allowHeaders = 'authorization, apikey, content-type, x-client-info',
): Record<string, string> {
  return {
    'Content-Type': 'application/json',
    'Cache-Control': 'no-store',
    'Vary': 'Origin',
    ...(matchedOrigin ? { 'Access-Control-Allow-Origin': matchedOrigin } : {}),
    'Access-Control-Allow-Headers': allowHeaders,
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
  };
}

export async function fetchWithTimeout(
  fetcher: typeof fetch,
  input: string | URL | Request,
  init: RequestInit | undefined,
  timeoutMs: number,
): Promise<Response> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetcher(input, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timeout);
  }
}

export function isTimeoutError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const name = (error as { name?: unknown }).name;
  return name === 'AbortError' || name === 'TimeoutError';
}
