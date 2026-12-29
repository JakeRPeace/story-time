import AsyncStorage from '@react-native-async-storage/async-storage';

import type { StorySummary } from './story-repository';

type SeenStorage = {
  getItem(key: string): Promise<string | null>;
  setItem(key: string, value: string): Promise<void>;
  removeItem(key: string): Promise<void>;
};

export type SeenStoryState = {
  initializedAt: string;
  cutoffAt?: string;
  ids: readonly string[];
  /** Lookup mirror for fast badge checks and backwards compatibility. */
  idMap: Readonly<Record<string, true>>;
};

type StoredSeenStateV2 = {
  initializedAt: string;
  cutoffAt?: string;
  ids: string[];
};

const MAX_SEEN_STORY_IDS = 500;
const LEGACY_KEY_PREFIX = 'storytime.seenStories.v1.';
const KEY_PREFIX = 'storytime.seenStories.v2.';

/** Shared frozen empty state for initial component rendering before load completes. */
export const EMPTY_SEEN_STORIES: Readonly<Record<string, true>> = Object.freeze({});

// Keep an in-memory mirror so returning from a Story clears "New" immediately on focus.
const memorySeenByViewer = new Map<string, StoredSeenStateV2>();

function storageKeyV2(viewerId: string): string {
  return `${KEY_PREFIX}${viewerId.replace(/[^A-Za-z0-9_-]/g, '_')}`;
}

function storageKeyV1(viewerId: string): string {
  return `${LEGACY_KEY_PREFIX}${viewerId.replace(/[^A-Za-z0-9_-]/g, '_')}`;
}

function toRecord(ids: readonly string[]): Record<string, true> {
  const map: Record<string, true> = {};
  for (const id of ids) {
    if (typeof id === 'string' && id.length > 0) map[id] = true;
  }
  return map;
}

function normalizeIds(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const ordered: string[] = [];
  for (const value of raw) {
    if (typeof value !== 'string' || value.length === 0 || seen.has(value)) continue;
    seen.add(value);
    ordered.push(value);
  }
  return ordered;
}

function capState(state: StoredSeenStateV2, nowIso: string): StoredSeenStateV2 {
  const unique = normalizeIds(state.ids);
  if (unique.length <= MAX_SEEN_STORY_IDS) {
    return {
      initializedAt: state.initializedAt,
      ...(state.cutoffAt ? { cutoffAt: state.cutoffAt } : {}),
      ids: unique,
    };
  }
  // When evicting beyond MAX_SEEN_STORY_IDS, advance cutoffAt so evicted older Stories
  // do not revert to "New".
  const existingCutoff = state.cutoffAt ? Date.parse(state.cutoffAt) : NaN;
  const nowMs = Date.parse(nowIso);
  const cutoffAt = Number.isFinite(existingCutoff) && existingCutoff >= nowMs ? state.cutoffAt! : nowIso;
  return {
    initializedAt: state.initializedAt,
    cutoffAt,
    ids: unique.slice(-MAX_SEEN_STORY_IDS),
  };
}

function parseV2(raw: string): StoredSeenStateV2 | undefined {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined;
    const obj = parsed as Record<string, unknown>;
    if (typeof obj.initializedAt !== 'string' || !Number.isFinite(Date.parse(obj.initializedAt))) return undefined;
    const cutoffAt = typeof obj.cutoffAt === 'string' && Number.isFinite(Date.parse(obj.cutoffAt))
      ? obj.cutoffAt
      : undefined;
    return {
      initializedAt: obj.initializedAt,
      ...(cutoffAt ? { cutoffAt } : {}),
      ids: normalizeIds(obj.ids),
    };
  } catch {
    return undefined;
  }
}

function toPublicMap(state: StoredSeenStateV2): Record<string, true> {
  return toRecord(state.ids);
}

function readCachedState(viewerId: string): StoredSeenStateV2 | undefined {
  return memorySeenByViewer.get(viewerId);
}

/** Clear all in-memory seen-Story mirrors on sign-out or account switch. */
export function clearSeenStoryCache(): void {
  memorySeenByViewer.clear();
}

/** Return the in-memory seen Story IDs for immediate badge updates on focus. */
export function getCachedSeenStoryIds(viewerId?: string): Readonly<Record<string, true>> {
  if (!viewerId) return EMPTY_SEEN_STORIES;
  const cached = readCachedState(viewerId);
  return cached ? toPublicMap(cached) : EMPTY_SEEN_STORIES;
}

/** Stories recorded by someone else stay "New" until opened or watermarked by install/eviction. */
export function isStoryNewForViewer(
  story: Pick<StorySummary, 'id' | 'readerId'> & { createdAt?: string },
  viewerId: string | undefined,
  seenIds: Readonly<Record<string, true>>,
  watermark?: { initializedAt?: string; cutoffAt?: string },
): boolean {
  if (!viewerId || !story.id || story.readerId === viewerId) return false;
  if (Object.hasOwn(seenIds, story.id)) return false;
  if (story.createdAt && watermark) {
    const createdMs = Date.parse(story.createdAt);
    if (Number.isFinite(createdMs)) {
      const cutoffMs = watermark.cutoffAt ? Date.parse(watermark.cutoffAt) : NaN;
      if (Number.isFinite(cutoffMs) && createdMs <= cutoffMs) return false;
      const initializedMs = watermark.initializedAt ? Date.parse(watermark.initializedAt) : NaN;
      if (Number.isFinite(initializedMs) && createdMs <= initializedMs) return false;
    }
  }
  return true;
}

/** Count Stories recorded by other Readers that this viewer has not opened yet. */
export function countNewStoriesForViewer(
  stories: readonly (Pick<StorySummary, 'id' | 'readerId'> & { createdAt?: string })[],
  viewerId: string | undefined,
  seenIds: Readonly<Record<string, true>>,
  watermark?: { initializedAt?: string; cutoffAt?: string },
): number {
  let count = 0;
  for (const story of stories) {
    if (isStoryNewForViewer(story, viewerId, seenIds, watermark)) count += 1;
  }
  return count;
}

/** Return the in-memory watermark timestamps for a viewer when loaded. */
export function getCachedSeenWatermark(viewerId?: string): { initializedAt?: string; cutoffAt?: string } | undefined {
  if (!viewerId) return undefined;
  const cached = readCachedState(viewerId);
  if (!cached) return undefined;
  return {
    initializedAt: cached.initializedAt,
    ...(cached.cutoffAt ? { cutoffAt: cached.cutoffAt } : {}),
  };
}

/** Load seen Story state (IDs and watermark timestamps only; never titles, names, or notes). */
export async function loadSeenStoryIds(
  viewerId: string,
  storage: Partial<SeenStorage> = AsyncStorage,
  now = Date.now(),
): Promise<Record<string, true>> {
  if (!viewerId) return {};
  const nowIso = new Date(now).toISOString();
  const cached = readCachedState(viewerId);
  if (typeof storage?.getItem !== 'function') return cached ? toPublicMap(cached) : {};
  try {
    const rawV2 = await storage.getItem(storageKeyV2(viewerId));
    let loaded: StoredSeenStateV2 | undefined = rawV2 ? parseV2(rawV2) : undefined;
    let migratedFromV1 = false;
    if (!loaded) {
      const rawV1 = await storage.getItem(storageKeyV1(viewerId));
      if (rawV1) {
        const legacyIds = normalizeIds(JSON.parse(rawV1));
        loaded = { initializedAt: '1970-01-01T00:00:00.000Z', ids: legacyIds };
        migratedFromV1 = true;
      } else {
        // Fresh install: watermark at now so existing backlog Stories are not all flagged "New".
        loaded = { initializedAt: nowIso, ids: [] };
        if (typeof storage?.setItem === 'function') {
          try {
            await storage.setItem(storageKeyV2(viewerId), JSON.stringify(loaded));
          } catch {
            // Keep in-memory state if device storage is temporarily unavailable.
          }
        }
      }
    }
    const mergedCutoff = [loaded.cutoffAt, cached?.cutoffAt]
      .filter((value): value is string => typeof value === 'string' && Number.isFinite(Date.parse(value)))
      .sort((a, b) => Date.parse(b) - Date.parse(a))[0];
    const initializedAt = cached && Date.parse(cached.initializedAt) < Date.parse(loaded.initializedAt)
      ? cached.initializedAt
      : loaded.initializedAt;
    const merged = capState({
      initializedAt,
      ...(mergedCutoff ? { cutoffAt: mergedCutoff } : {}),
      ids: [...loaded.ids, ...(cached?.ids ?? [])],
    }, nowIso);
    memorySeenByViewer.set(viewerId, merged);
    if (migratedFromV1 && typeof storage?.setItem === 'function') {
      try {
        await storage.setItem(storageKeyV2(viewerId), JSON.stringify(merged));
        if (typeof storage?.removeItem === 'function') {
          await storage.removeItem(storageKeyV1(viewerId));
        }
      } catch {
        // Keep in-memory state if migration write fails; retry next load.
      }
    }
    return toPublicMap(merged);
  } catch {
    return cached ? toPublicMap(cached) : {};
  }
}

/** Mark one Story as seen for this viewer and persist the capped v2 state safely. */
export async function markStorySeen(
  viewerId: string,
  storyId: string,
  storage: Partial<SeenStorage> = AsyncStorage,
  now = Date.now(),
): Promise<Record<string, true>> {
  if (!viewerId || !storyId) return {};
  const nowIso = new Date(now).toISOString();
  let existing = readCachedState(viewerId);
  let readFailed = false;
  if (!existing) {
    if (typeof storage?.getItem === 'function') {
      try {
        const rawV2 = await storage.getItem(storageKeyV2(viewerId));
        existing = rawV2 ? parseV2(rawV2) : undefined;
        if (!existing) {
          const rawV1 = await storage.getItem(storageKeyV1(viewerId));
          existing = rawV1
            ? { initializedAt: '1970-01-01T00:00:00.000Z', ids: normalizeIds(JSON.parse(rawV1)) }
            : { initializedAt: nowIso, ids: [] };
        }
      } catch {
        // Do not overwrite persisted storage when reading fails transiently.
        readFailed = true;
        existing = { initializedAt: nowIso, ids: [] };
      }
    } else {
      existing = { initializedAt: nowIso, ids: [] };
    }
  }
  const next = capState({
    initializedAt: existing.initializedAt,
    ...(existing.cutoffAt ? { cutoffAt: existing.cutoffAt } : {}),
    ids: [...existing.ids.filter((id) => id !== storyId), storyId],
  }, nowIso);
  memorySeenByViewer.set(viewerId, next);
  if (!readFailed && typeof storage?.setItem === 'function') {
    try {
      await storage.setItem(storageKeyV2(viewerId), JSON.stringify(next));
    } catch {
      // Keep the in-memory state if device storage is temporarily unavailable.
    }
  }
  return toPublicMap(next);
}
