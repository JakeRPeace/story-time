import { localStoryRepository, createDraft, saveDraftClip, saveDraftTitle, saveDraftReservedBookshelf, finishDraft, discardDraft, getActiveDraft, getDraftPlaybackSource, listRecoveredRecordings, restoreOlderStories, startFreshKeepingFiles, repairProtection, retryPendingTake, discardPendingTake, recoverPendingTake, dismissPendingTakeCheck, assignRecoveredRecordingReader, keepRecoveredRecording, getDraftForUpload } from './local-story-repository';
import { supabaseStoryRepository } from './supabase-story-repository';
import type { StoryRepository } from './story-repository';
import type { RecordingRepository } from './recording-repository';
import { supabaseStoriesSelected } from './hosted-preview';
import { storyMediaFiles, uploadStoryMediaFile } from './read-story-media';
import { submitStory } from './submit-story';
import type { StoryPublishResult, StoryUploadProgress } from './story-media';

/** The app-wide async-capable repository seam; local remains the release default. */
export const storyRepository: StoryRepository = supabaseStoriesSelected
  ? supabaseStoryRepository
  : localStoryRepository;

import { supabaseFamilyRepository } from './supabase-family-repository';
import type { FamilyRepository } from './family-repository';

const localFamilyRepository: FamilyRepository = {
  async getProfile() { return undefined; },
  async saveProfile() { throw new Error('Account setup is unavailable in local mode'); },
  async listOwnedBookshelves() { return []; },
  async createChildBookshelf() { throw new Error('Child Bookshelves are unavailable in local mode'); },
  async updateChildBookshelf() { throw new Error('Child settings are unavailable in local mode'); },
  async deleteChildBookshelf() { throw new Error('Available only in hosted preview.'); },
  async deleteMyAccount() { throw new Error('Available only in hosted preview.'); },
  async listReusableStories() { return []; },
  async shareStories() { throw new Error('Sharing is unavailable in local mode'); },
};

// Parent account setup is available only with the hosted repository selected.
export const familyRepository: FamilyRepository = supabaseStoriesSelected
  ? supabaseFamilyRepository
  : localFamilyRepository;
export type { FamilyRepository, ParentProfile, CreateChildBookshelfInput } from './family-repository';

export function useStoryRepository() {
  return storyRepository;
}

import { useAppStories, invalidateLibraryRemoteCache } from './use-app-stories';
export { useAppStories, invalidateLibraryRemoteCache };

/** Return the Story id and Bookshelves that were actually linked for navigation. */
export async function submitDraft(
  id: string,
  readerId?: string,
  options?: {
    title?: string;
    note?: string;
    bookshelfIds?: readonly string[];
    primaryBookshelfId?: string;
    onProgress?: (progress: StoryUploadProgress) => void;
  },
): Promise<StoryPublishResult> {
  if (!supabaseStoriesSelected) {
    const linkedBookshelfIds = await finishDraft(id, readerId, options);
    return { storyId: id, linkedBookshelfIds };
  }
  const draft = getDraftForUpload(id);
  if (readerId && readerId !== draft.readerId) throw new Error('Only the Reader who recorded this Story can add it');
  const result = await submitStory(draft, options, {
    files: storyMediaFiles,
    uploadFile: (source, index, url, onProgress) => uploadStoryMediaFile(source, index, url, onProgress),
    publish: (upload) => supabaseStoryRepository.publishStory(upload),
    discard: (id) => discardDraft(id, draft),
    reserveDraftBookshelf: (id, readerId, bookshelfId) => saveDraftReservedBookshelf(id, readerId, bookshelfId, draft),
  });
  invalidateLibraryRemoteCache();
  return result;
}

export async function submitRecoveredRecording(id: string, readerId: string): Promise<StoryPublishResult> {
  if (!supabaseStoriesSelected) {
    const draft = getDraftForUpload(id);
    await keepRecoveredRecording(id, readerId);
    return { storyId: id, linkedBookshelfIds: [draft.bookshelfId] };
  }
  const draft = getDraftForUpload(id);
  if (!draft.recovered || draft.readerId !== readerId) throw new Error('Only the assigned Reader can add this recording');
  return submitDraft(id, readerId);
}

export {
  createDraft, saveDraftClip, saveDraftTitle, saveDraftBookshelfSelection, saveDraftStorySelection, finishDraft, discardDraft, discardDraftReplacement, deleteStory, restoreStory, shareStoryToBookshelf, updateStoryNote, getActiveDraft, getDraftPlaybackSource, listRecoveredRecordings, restoreOlderStories, startFreshKeepingFiles,
  repairProtection, assignRecoveredRecordingReader, keepRecoveredRecording,
  useLocalStories, hydrateLocalStories, retryLoad, dismissRecoveryNotice, DraftExistsError,
  rememberPendingRecording, retryPendingTake, discardPendingTake, recoverPendingTake, dismissPendingTakeCheck,
} from './local-story-repository';
export type { StoryUploadProgress } from './story-media';
export type { RecordingRepository } from './recording-repository';
export type { PendingTake, RestoreResult, DraftStorySelection, DraftBookSelection } from './local-manifest-core';
export { NeedsCheckError, normalizeStoryTitleInput, sanitizeDraftStorySelection, PENDING_TAKE_CHECK_MESSAGE, PENDING_TAKE_UNSAVED_MESSAGE, PROTECTION_CHECK_MESSAGE, STORY_NOTE_MAX_LENGTH, STORY_TITLE_MAX_LENGTH } from './local-manifest-core';
export { STORY_MEDIA_TOO_LONG_MESSAGE } from './story-media';
export { storiesForChild } from './story-summary';
export { resolveBookshelfCapabilities, type BookshelfCapabilities } from './bookshelf-capabilities';

export const recordingRepository: RecordingRepository = { createDraft, saveDraftClip, saveDraftTitle, finishDraft: async (...args) => { await submitDraft(...args); }, discardDraft, getActiveDraft, getDraftPlaybackSource, listRecoveredRecordings, restoreOlderStories, startFreshKeepingFiles, repairProtection, retryPendingTake, discardPendingTake, recoverPendingTake, dismissPendingTakeCheck, assignRecoveredRecordingReader, keepRecoveredRecording: async (...args) => { await submitRecoveredRecording(...args); } };
export const useRecordingRepository = () => recordingRepository;
