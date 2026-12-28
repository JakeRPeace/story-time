export type EdgeFunctionErrorPayload = {
  code?: unknown;
  error?: unknown;
  message?: unknown;
};

type ResponseLike = {
  clone?: () => ResponseLike;
  json?: () => Promise<unknown>;
  text?: () => Promise<string>;
  code?: unknown;
  error?: unknown;
  message?: unknown;
};

function isPayloadObject(value: unknown): value is EdgeFunctionErrorPayload {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

async function parseResponseLike(candidate: ResponseLike): Promise<EdgeFunctionErrorPayload | undefined> {
  if (typeof candidate.json === 'function') {
    try {
      const parsed = await candidate.json();
      if (isPayloadObject(parsed)) return parsed;
    } catch {
      // Fall through to text() when json() fails or the body is already parsed differently.
    }
  }
  if (typeof candidate.text === 'function') {
    try {
      const raw = await candidate.text();
      if (raw.trim()) {
        const parsed = JSON.parse(raw);
        if (isPayloadObject(parsed)) return parsed;
      }
    } catch {
      return undefined;
    }
  }
  return undefined;
}

/**
 * Safely extract a JSON error payload from a Supabase Edge Function error context.
 * Uses duck-typing because React Native's fetch polyfill may fail `instanceof Response`
 * or throw from `Response.clone()`.
 */
export async function readEdgeFunctionErrorPayload(
  context: unknown,
): Promise<EdgeFunctionErrorPayload | undefined> {
  if (!context || typeof context !== 'object') return undefined;
  const candidate = context as ResponseLike;

  if (typeof candidate.clone === 'function') {
    try {
      const cloned = candidate.clone();
      const parsed = await parseResponseLike(cloned);
      if (parsed) return parsed;
    } catch {
      // React Native whatwg-fetch can throw on clone(); fall back to reading directly.
    }
  }

  if (typeof candidate.json === 'function' || typeof candidate.text === 'function') {
    return parseResponseLike(candidate);
  }

  if (
    typeof candidate.error === 'string' ||
    typeof candidate.message === 'string' ||
    typeof candidate.code === 'string'
  ) {
    return candidate;
  }

  return undefined;
}
