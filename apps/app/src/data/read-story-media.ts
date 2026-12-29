import { Asset } from 'expo-asset';
import { File, FileMode } from 'expo-file-system';
import { assertHostedMediaSource } from './hosted-preview';
import { safeOperationError } from './client-failure-reporting';
import { localStore } from './local-store';
import {
  STORY_MEDIA_CAMERA_MAX_BYTES,
  STORY_MEDIA_MAX_BYTES,
  STORY_MEDIA_TOO_LONG_MESSAGE,
  type StoryMediaSource,
} from './story-media';

/**
 * Largest allowed segment. With Mux on, every camera segment is streamed from disk (never read into
 * memory), so each may be as large as the recorder's 30 minute budget and storyMediaFiles also bounds
 * their sum by it. Every other file is read into memory for Storage (or the sample upload) and stays
 * at 50 MiB. Sizes are checked before anything is reserved or uploaded.
 */
function segmentLimit(source: StoryMediaSource): number {
  return typeof source === 'object' && process.env.EXPO_PUBLIC_MUX_UPLOAD === 'on'
    ? STORY_MEDIA_CAMERA_MAX_BYTES
    : STORY_MEDIA_MAX_BYTES;
}

function cameraFile(path: string, limit: number): File {
  const uri = localStore.resolveClipUri(path);
  if (!uri) throw new Error('Recording unavailable');
  const file = new File(uri);
  if (!file.exists || !Number.isSafeInteger(file.size) || file.size <= 0) throw new Error('Recording size unavailable');
  if (file.size > limit) throw new Error(STORY_MEDIA_TOO_LONG_MESSAGE);
  return file;
}

/**
 * One byte reader per upload segment, in play order. The bundled sample is always allowed; camera
 * segments (document-relative paths resolved and integrity-checked by the local store) only when
 * assertHostedMediaSource accepts them, i.e. EXPO_PUBLIC_CAMERA_UPLOAD=on. Sizes are checked up
 * front so an oversize segment is rejected before anything is reserved or uploaded. A reader never
 * loads more than 50 MiB; larger single files go through uploadStoryMediaFile instead.
 */
export function storyMediaFiles(source: StoryMediaSource): (() => Promise<ArrayBuffer>)[] {
  assertHostedMediaSource(source);
  const read = async (file: File) => {
    if (!file.exists || !Number.isSafeInteger(file.size) || file.size <= 0) throw new Error('Recording size unavailable');
    if (file.size > STORY_MEDIA_MAX_BYTES) throw new Error(STORY_MEDIA_TOO_LONG_MESSAGE);
    return file.arrayBuffer();
  };
  if (typeof source === 'object') {
    const limit = segmentLimit(source);
    const segments = source.relativePaths.map((path) => cameraFile(path, limit));
    // The segments of one Story share the recorder's 30 minute budget on Mux.
    if (limit === STORY_MEDIA_CAMERA_MAX_BYTES &&
      segments.reduce((total, file) => total + file.size, 0) > STORY_MEDIA_CAMERA_MAX_BYTES) {
      throw new Error(STORY_MEDIA_TOO_LONG_MESSAGE);
    }
    return segments.map((file) => () => read(file));
  }
  return [async () => {
    const asset = Asset.fromModule(source);
    await asset.downloadAsync();
    if (!asset.localUri) throw new Error('Recording unavailable');
    return read(new File(asset.localUri));
  }];
}

/** 4 MiB = 16 × 256 KiB (GCS/Mux resumable upload chunk alignment). */
const RESUMABLE_CHUNK_BYTES = 4 * 1024 * 1024;
const MAX_CHUNK_RETRIES = 3;

function parseCommittedEnd(rangeHeader: string | null): number {
  if (!rangeHeader) return 0;
  const match = /^bytes=0-(\d+)$/i.exec(rangeHeader.trim());
  if (!match) return 0;
  const lastByte = Number(match[1]);
  return Number.isSafeInteger(lastByte) && lastByte >= 0 ? lastByte + 1 : 0;
}

async function probeResumableOffset(url: string, totalBytes: number): Promise<{ done: boolean; offset: number }> {
  const response = await fetch(url, {
    method: 'PUT',
    headers: { 'Content-Range': `bytes */${totalBytes}` },
  });
  if (response.status >= 200 && response.status < 300) return { done: true, offset: totalBytes };
  if (response.status === 308) {
    return { done: false, offset: Math.min(totalBytes, parseCommittedEnd(response.headers.get('range'))) };
  }
  if (response.status === 404 || response.status === 410) {
    throw Object.assign(new Error('Upload failed'), { phase: 'uploadMedia', status: response.status });
  }
  return { done: false, offset: 0 };
}

/**
 * Streams one camera segment from disk to a Mux/GCS resumable direct-upload URL in
 * 256 KiB-aligned 4 MiB chunks via FileHandle, so recordings up to ~1 GiB never load
 * into JavaScript memory and interrupted uploads resume at the server-committed offset.
 * Note: never pass `redirect: 'error'` because Android OkHttp treats HTTP 308 as redirect.
 * Errors are replaced with a fixed message because native errors can embed the URL.
 */
export async function uploadStoryMediaFile(
  source: StoryMediaSource,
  index: number,
  url: string,
  onProgress?: (fraction: number) => void,
): Promise<void> {
  assertHostedMediaSource(source);
  if (typeof source !== 'object' || new URL(url).protocol !== 'https:') throw new Error('Recording unavailable');
  const path = source.relativePaths[index];
  if (path === undefined) throw new Error('Recording unavailable');
  const file = cameraFile(path, segmentLimit(source));
  const totalBytes = file.size;
  let handle: ReturnType<File['open']> | undefined;
  try {
    let offset = 0;
    try {
      const probe = await probeResumableOffset(url, totalBytes);
      if (probe.done) {
        onProgress?.(1);
        return;
      }
      offset = probe.offset;
    } catch (error) {
      const status = typeof error === 'object' && error !== null && 'status' in error
        ? Number((error as { status?: unknown }).status)
        : undefined;
      if (status === 404 || status === 410) throw error;
      offset = 0;
    }
    if (offset > 0) onProgress?.(Math.min(1, offset / totalBytes));

    handle = file.open(FileMode.ReadOnly);
    if (handle.size !== totalBytes) throw new Error('Recording size unavailable');

    let retries = 0;
    while (offset < totalBytes) {
      const chunkLength = Math.min(RESUMABLE_CHUNK_BYTES, totalBytes - offset);
      handle.offset = offset;
      const chunk = await handle.readBytes(chunkLength);
      if (chunk.byteLength !== chunkLength) throw new Error('Recording size unavailable');
      const endByte = offset + chunkLength - 1;
      let response: Response;
      try {
        response = await fetch(url, {
          method: 'PUT',
          headers: {
            'Content-Type': 'video/mp4',
            'Content-Range': `bytes ${offset}-${endByte}/${totalBytes}`,
          },
          body: chunk,
        });
      } catch (networkError) {
        if (retries < MAX_CHUNK_RETRIES) {
          retries += 1;
          try {
            const probe = await probeResumableOffset(url, totalBytes);
            if (probe.done) {
              onProgress?.(1);
              return;
            }
            offset = probe.offset;
          } catch {
            // Retry from current offset on transient probe error.
          }
          continue;
        }
        throw networkError;
      }

      if (response.status >= 200 && response.status < 300) {
        offset = totalBytes;
        onProgress?.(1);
        return;
      }
      if (response.status === 308) {
        const committed = parseCommittedEnd(response.headers.get('range'));
        const nextOffset = committed > offset ? Math.min(totalBytes, committed) : offset + chunkLength;
        offset = nextOffset;
        retries = 0;
        onProgress?.(Math.min(1, Math.max(0, offset / totalBytes)));
        continue;
      }
      if (response.status >= 500 && retries < MAX_CHUNK_RETRIES) {
        retries += 1;
        try {
          const probe = await probeResumableOffset(url, totalBytes);
          if (probe.done) {
            onProgress?.(1);
            return;
          }
          offset = probe.offset;
        } catch {
          // Retry same offset if probe fails.
        }
        continue;
      }
      throw Object.assign(new Error('Upload failed'), { phase: 'uploadMedia', status: response.status });
    }
  } catch (error) {
    if (error instanceof Error && error.message === 'Upload failed' && 'status' in error) {
      throw error;
    }
    throw safeOperationError('Upload failed', 'uploadMedia', error);
  } finally {
    try { handle?.close(); } catch { /* Best-effort close. */ }
  }
}
