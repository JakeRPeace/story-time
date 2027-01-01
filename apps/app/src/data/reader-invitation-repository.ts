import { reportClientFailure } from './client-failure-reporting';
import { readEdgeFunctionErrorPayload } from './edge-function-error';
import { getSupabaseClient } from './supabase-client';
import { supabaseStoriesSelected } from './hosted-preview';

export type ReaderInvitationStatus = 'pending' | 'active' | 'expired' | 'declined' | 'removed';
export type InvitedBookshelfRole = 'reader' | 'parent';

export type ReaderInvitation = {
  id: string;
  /** Auth user id is present only after an invitation has been accepted. */
  readerId?: string;
  email: string;
  displayName?: string;
  status: ReaderInvitationStatus;
  role?: InvitedBookshelfRole;
  bookshelfIds: string[];
  expiresAt?: string;
  storyCount?: number;
};

export type SendReaderInvitationInput = {
  email: string;
  displayName?: string;
  bookshelfIds: string[];
  role?: InvitedBookshelfRole;
};

export interface ReaderInvitationRepository {
  readonly available: boolean;
  listForBookshelf(bookshelfId: string): Promise<ReaderInvitation[]>;
  send(input: SendReaderInvitationInput): Promise<void>;
  createLink(
    bookshelfId: string,
    options?: { role?: InvitedBookshelfRole },
  ): Promise<{ invitationId: string; inviteUrl: string; expiresAt?: string }>;
  cancel(invitationId: string): Promise<void>;
  resend(invitationId: string): Promise<void>;
  removeReader(bookshelfId: string, readerId: string): Promise<void>;
}

export class ReaderInvitationsUnavailableError extends Error {
  constructor(message = 'Reader invitations are not available right now. No access changed.') {
    super(message);
    this.name = 'ReaderInvitationsUnavailableError';
  }
}

type ServerReader = {
  id?: unknown;
  reader_id?: unknown;
  email?: unknown;
  display_name?: unknown;
  status?: unknown;
  role?: unknown;
  bookshelf_ids?: unknown;
  expires_at?: unknown;
  story_count?: unknown;
};

async function invoke<T>(action: Record<string, unknown>): Promise<T> {
  try {
    const client = await getSupabaseClient();
    const { data, error } = await client.functions.invoke('reader-invitations', { body: action });
    if (error) {
      reportClientFailure({ source: 'invite', phase: typeof action.action === 'string' ? action.action : 'request', error });
      const payload = await readEdgeFunctionErrorPayload(error.context);
      if (typeof payload?.error === 'string' && payload.error.trim()) {
        throw new ReaderInvitationsUnavailableError(payload.error.trim());
      }
      throw new ReaderInvitationsUnavailableError();
    }
    return data as T;
  } catch (error) {
    if (error instanceof ReaderInvitationsUnavailableError) throw error;
    reportClientFailure({ source: 'invite', phase: typeof action.action === 'string' ? action.action : 'request', error });
    throw new ReaderInvitationsUnavailableError();
  }
}

function mapReader(value: ServerReader): ReaderInvitation {
  const status = value.status;
  if (typeof value.id !== 'string' || typeof value.email !== 'string' ||
    !['pending', 'active', 'expired', 'declined', 'removed'].includes(String(status)) ||
    !Array.isArray(value.bookshelf_ids) || value.bookshelf_ids.some((id) => typeof id !== 'string')) {
    throw new ReaderInvitationsUnavailableError('Reader information could not be read. No access changed.');
  }
  return {
    id: value.id,
    ...(typeof value.reader_id === 'string' ? { readerId: value.reader_id } : {}),
    email: value.email,
    ...(typeof value.display_name === 'string' && value.display_name ? { displayName: value.display_name } : {}),
    status: status as ReaderInvitationStatus,
    ...(value.role === 'parent' || value.role === 'reader' ? { role: value.role } : {}),
    bookshelfIds: value.bookshelf_ids as string[],
    ...(typeof value.story_count === 'number' || (typeof value.story_count === 'string' && /^\d+$/.test(value.story_count))
      ? { storyCount: Number(value.story_count) }
      : {}),
    ...(typeof value.expires_at === 'string' ? { expiresAt: value.expires_at } : {}),
  };
}

/** Server-confirmed invitation and membership operations. */
export const readerInvitationRepository: ReaderInvitationRepository = {
  available: supabaseStoriesSelected,
  async listForBookshelf(bookshelfId) {
    const response = await invoke<{ readers?: unknown }>({ action: 'list', bookshelfId });
    if (!Array.isArray(response.readers)) {
      throw new ReaderInvitationsUnavailableError('Readers could not be loaded. No access changed.');
    }
    return response.readers.map((value) => mapReader(value as ServerReader));
  },
  async send(input) {
    const { role, ...rest } = input;
    await invoke({
      action: 'send',
      ...rest,
      ...(role === 'parent' ? { role: 'parent' } : {}),
    });
  },
  async createLink(bookshelfId, options) {
    const response = await invoke<{ invitationId?: unknown; inviteUrl?: unknown; expiresAt?: unknown }>({
      action: 'create_link',
      bookshelfId,
      ...(options?.role === 'parent' ? { role: 'parent' } : {}),
    });
    if (typeof response.invitationId !== 'string' || typeof response.inviteUrl !== 'string' || !response.inviteUrl.includes('#token=')) {
      throw new ReaderInvitationsUnavailableError('The invite link could not be created. No access changed.');
    }
    return {
      invitationId: response.invitationId,
      inviteUrl: response.inviteUrl,
      ...(typeof response.expiresAt === 'string' ? { expiresAt: response.expiresAt } : {}),
    };
  },
  async cancel(invitationId) {
    await invoke({ action: 'cancel', invitationId });
  },
  async resend(invitationId) {
    await invoke({ action: 'resend', invitationId });
  },
  async removeReader(bookshelfId, readerId) {
    await invoke({ action: 'remove', bookshelfId, readerId });
  },
};
