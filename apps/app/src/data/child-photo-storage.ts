import { randomUUID } from 'expo-crypto';

import { getSupabaseClient } from '@/data/supabase-client';

const BUCKET = 'child-photos';
const PHOTO_PATH = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.(jpg|png)$/;
const SIGNED_URL_SECONDS = 300;
const SIGNED_URL_CACHE_TTL_MS = 240_000;
const SIGNED_URL_CACHE_MAX = 100;

const signedUrlCache = new Map<string, { url: string; expiresAt: number }>();

type PhotoRow = { photo_path?: string | null; previous_photo_path?: string | null };

function photoRow(data: unknown): PhotoRow | undefined {
  return Array.isArray(data) ? data[0] as PhotoRow | undefined : undefined;
}

export function clearChildPhotoUrlCache(): void {
  signedUrlCache.clear();
}

export function invalidateChildPhotoUrl(path: string | undefined): void {
  if (path) signedUrlCache.delete(path);
}

/** Short-lived signed URL for the current child photo. Public URLs are never used. */
export async function signedChildPhotoUrl(
  path: string | undefined,
  options?: { forceRefresh?: boolean },
): Promise<string | undefined> {
  if (!path || !PHOTO_PATH.test(path)) return undefined;
  if (options?.forceRefresh) {
    signedUrlCache.delete(path);
  } else {
    const cached = signedUrlCache.get(path);
    if (cached && cached.expiresAt > Date.now()) {
      return cached.url;
    }
    if (cached) signedUrlCache.delete(path);
  }
  try {
    const client = await getSupabaseClient();
    const { data, error } = await client.storage.from(BUCKET).createSignedUrl(path, SIGNED_URL_SECONDS);
    if (error || !data?.signedUrl) return undefined;
    signedUrlCache.set(path, { url: data.signedUrl, expiresAt: Date.now() + SIGNED_URL_CACHE_TTL_MS });
    if (signedUrlCache.size > SIGNED_URL_CACHE_MAX) {
      const oldest = signedUrlCache.keys().next().value;
      if (oldest) signedUrlCache.delete(oldest);
    }
    return data.signedUrl;
  } catch {
    return undefined;
  }
}

export async function uploadChildPhoto(bookshelfId: string, childId: string, bytes: Uint8Array): Promise<string> {
  const photoId = randomUUID();
  const path = `${bookshelfId}/${childId}/${photoId}.jpg`;
  if (!PHOTO_PATH.test(path)) throw new Error('This photo could not be saved. Try again.');
  const client = await getSupabaseClient();
  const { error: uploadError } = await client.storage.from(BUCKET).upload(path, bytes, {
    contentType: 'image/jpeg',
    upsert: false,
  });
  if (uploadError) throw new Error('We couldn’t upload this photo. Try again.');
  const { data, error } = await client.rpc('set_child_profile_photo', {
    target_bookshelf_id: bookshelfId,
    target_photo_path: path,
  });
  const saved = photoRow(data);
  if (error || saved?.photo_path !== path) {
    try { await client.storage.from(BUCKET).remove([path]); } catch { /* Best-effort rollback cleanup. */ }
    throw new Error('We couldn’t save this photo. Try again.');
  }
  const previous = saved.previous_photo_path;
  if (typeof previous === 'string' && previous !== path) {
    signedUrlCache.delete(previous);
    try {
      await client.storage.from(BUCKET).remove([previous]);
    } catch {
      // Migration 0021 trigger already queued async cleanup in child_photo_deletions.
    }
  }
  return path;
}

export async function clearChildPhoto(bookshelfId: string): Promise<void> {
  const client = await getSupabaseClient();
  const { data, error } = await client.rpc('set_child_profile_photo', {
    target_bookshelf_id: bookshelfId,
    target_photo_path: null,
  });
  if (error) throw new Error('We couldn’t remove this photo. Try again.');
  const previous = photoRow(data)?.previous_photo_path;
  if (typeof previous === 'string') {
    signedUrlCache.delete(previous);
    try {
      await client.storage.from(BUCKET).remove([previous]);
    } catch {
      // Migration 0021 trigger already queued async cleanup in child_photo_deletions.
    }
  }
}
