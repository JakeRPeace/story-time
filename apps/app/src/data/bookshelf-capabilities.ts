import type { Role } from '@/auth/types';

/**
 * Per-Bookshelf capabilities derived from ownership and active membership.
 * Replaces global "Parent mode" vs. "Reader mode" UI branching so one unified
 * interface works seamlessly for owners, invited contributors, and mixed accounts.
 */
export type BookshelfCapabilities = {
  /** Owns this Bookshelf (exclusive authority for deletion and Co-Parent management). */
  isOwner: boolean;
  /** Manages this child’s Bookshelf (photo, name, invite links, Readers). True for Owner and Co-Parent. */
  canManage: boolean;
  /** Can view, invite, and remove Readers on this Bookshelf. True for Owner and Co-Parent. */
  canManageReaders: boolean;
  /** Can invite and remove Co-Parents on this Bookshelf. Owner-only. */
  canManageCoParents: boolean;
  /** Can permanently delete this Bookshelf. Owner-only. */
  canDeleteBookshelf: boolean;
  /** Can browse every Story on this Bookshelf (false = own Stories only). */
  canViewAllStories: boolean;
  /** Can record and add a Story to this Bookshelf. */
  canRecordStory: boolean;
};

export type BookshelfCapabilityTarget = {
  ownerId?: string;
  viewerRole?: Role;
  recordable?: boolean;
};

export type BookshelfCapabilityViewer = {
  id?: string;
  role?: Role;
};

export function resolveBookshelfCapabilities(
  bookshelf: BookshelfCapabilityTarget | undefined,
  viewer: BookshelfCapabilityViewer | null | undefined,
): BookshelfCapabilities {
  if (!bookshelf || !viewer?.id) {
    return {
      isOwner: false,
      canManage: false,
      canManageReaders: false,
      canManageCoParents: false,
      canDeleteBookshelf: false,
      canViewAllStories: false,
      canRecordStory: false,
    };
  }
  const effectiveRole = bookshelf.viewerRole ?? viewer.role;
  const isParent = effectiveRole === 'parent';
  const isOwner = isParent && (!bookshelf.ownerId || bookshelf.ownerId === viewer.id);
  const canViewAllStories = isParent;
  const canRecordStory = bookshelf.recordable !== false && (isParent || effectiveRole === 'reader');
  return {
    isOwner,
    canManage: isParent,
    canManageReaders: isParent,
    canManageCoParents: isOwner,
    canDeleteBookshelf: isOwner,
    canViewAllStories,
    canRecordStory,
  };
}
