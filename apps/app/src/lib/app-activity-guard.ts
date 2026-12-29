import { useEffect } from 'react';

import { activateKeepAwake, deactivateKeepAwake } from '@/lib/keep-awake';

export type AppActivityScope = 'recording' | 'uploading' | 'playback' | 'story-time';

const KEEP_AWAKE_TAGS: Partial<Record<AppActivityScope, string>> = {
  recording: 'storytime-recording',
  uploading: 'storytime-uploading',
};

const activeCounts: Record<AppActivityScope, number> = {
  recording: 0,
  uploading: 0,
  playback: 0,
  'story-time': 0,
};

const listeners = new Set<() => void>();

function emit(): void {
  listeners.forEach((listener) => listener());
}

/**
 * Ref-counted activity guard so background OTA reloads and diagnostic overlays
 * do not interrupt active recording, uploads, playback, or Story Time mode.
 * Also keeps the screen awake during active recording and uploads.
 */
export function acquireAppActivityGuard(scope: AppActivityScope): () => void {
  activeCounts[scope] += 1;
  if (activeCounts[scope] === 1) {
    const tag = KEEP_AWAKE_TAGS[scope];
    if (tag) activateKeepAwake(tag);
    emit();
  }
  let released = false;
  return () => {
    if (released) return;
    released = true;
    activeCounts[scope] = Math.max(0, activeCounts[scope] - 1);
    if (activeCounts[scope] === 0) {
      const tag = KEEP_AWAKE_TAGS[scope];
      if (tag) deactivateKeepAwake(tag);
      emit();
    }
  };
}

export function hasAppActivityGuard(scope: AppActivityScope): boolean {
  return activeCounts[scope] > 0;
}

export function hasAnyAppActivityGuard(): boolean {
  return (
    activeCounts.recording > 0 ||
    activeCounts.uploading > 0 ||
    activeCounts.playback > 0 ||
    activeCounts['story-time'] > 0
  );
}

export function subscribeAppActivityGuards(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function useAppActivityGuard(scope: AppActivityScope, active: boolean): void {
  useEffect(() => {
    if (!active) return;
    return acquireAppActivityGuard(scope);
  }, [scope, active]);
}
