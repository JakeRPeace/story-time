import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

import { DEFAULT_STUBS, loadTsModule } from './ts-test-loader.mjs';

const { resolveBookshelfCapabilities } = loadTsModule('@/data/bookshelf-capabilities');

// 1. Capabilities matrix for Owner, Co-Parent, Reader, and unauthenticated.
assert.deepEqual(
  resolveBookshelfCapabilities({ viewerRole: 'parent', ownerId: 'owner-1', recordable: true }, { id: 'owner-1', role: 'parent' }),
  {
    isOwner: true,
    canManage: true,
    canManageReaders: true,
    canManageCoParents: true,
    canDeleteBookshelf: true,
    canViewAllStories: true,
    canRecordStory: true,
  },
);
assert.deepEqual(
  resolveBookshelfCapabilities({ viewerRole: 'parent', ownerId: 'owner-1', recordable: true }, { id: 'coparent-1', role: 'reader' }),
  {
    isOwner: false,
    canManage: true,
    canManageReaders: true,
    canManageCoParents: false,
    canDeleteBookshelf: false,
    canViewAllStories: true,
    canRecordStory: true,
  },
  'Co-Parent gets day-to-day Parent capabilities even if global role defaults to reader',
);

// 2. Reader invitation repository maps role and passes role: 'parent' only when requested.
const invokedPayloads = [];
const { readerInvitationRepository } = loadTsModule('@/data/reader-invitation-repository', {
  stubs: {
    './hosted-preview': { supabaseStoriesSelected: true },
    './client-failure-reporting': { reportClientFailure: () => {} },
    './edge-function-error': { readEdgeFunctionErrorPayload: async () => undefined },
    './supabase-client': {
      getSupabaseClient: async () => ({
        functions: {
          invoke: async (_name, { body }) => {
            invokedPayloads.push(body);
            if (body.action === 'list') {
              return {
                data: {
                  readers: [
                    {
                      id: 'inv-coparent',
                      reader_id: 'user-coparent',
                      email: 'coparent@example.com',
                      display_name: 'Synthetic Co-Parent',
                      status: 'active',
                      role: 'parent',
                      bookshelf_ids: ['shelf-1'],
                      story_count: 2,
                    },
                    {
                      id: 'inv-reader',
                      reader_id: 'user-reader',
                      email: 'reader@example.com',
                      display_name: 'Synthetic Reader',
                      status: 'active',
                      role: 'reader',
                      bookshelf_ids: ['shelf-1'],
                      story_count: 1,
                    },
                  ],
                },
                error: null,
              };
            }
            if (body.action === 'create_link') {
              return {
                data: {
                  invitationId: 'inv-link-1',
                  inviteUrl: 'https://story.peaces.lol/invite#token=' + 'a'.repeat(64),
                },
                error: null,
              };
            }
            return { data: { ok: true }, error: null };
          },
        },
      }),
    },
  },
});

const listed = await readerInvitationRepository.listForBookshelf('shelf-1');
assert.equal(listed[0].role, 'parent');
assert.equal(listed[1].role, 'reader');

await readerInvitationRepository.createLink('shelf-1');
await readerInvitationRepository.createLink('shelf-1', { role: 'parent' });
await readerInvitationRepository.send({ email: 'reader@example.com', bookshelfIds: ['shelf-1'] });
await readerInvitationRepository.send({ email: 'coparent@example.com', bookshelfIds: ['shelf-1'], role: 'parent' });
assert.deepEqual(invokedPayloads[1], { action: 'create_link', bookshelfId: 'shelf-1' });
assert.deepEqual(invokedPayloads[2], { action: 'create_link', bookshelfId: 'shelf-1', role: 'parent' });
assert.deepEqual(invokedPayloads[3], { action: 'send', email: 'reader@example.com', bookshelfIds: ['shelf-1'] });
assert.deepEqual(invokedPayloads[4], { action: 'send', email: 'coparent@example.com', bookshelfIds: ['shelf-1'], role: 'parent' });

// Minimal stateful JSX tree renderer (zero external renderer dependencies).
function createHookHarness() {
  let slots = [];
  let cursor = 0;
  const reactStub = {
    ...DEFAULT_STUBS.react,
    useState(initial) {
      const i = cursor++;
      if (!(i in slots)) slots[i] = typeof initial === 'function' ? initial() : initial;
      return [slots[i], (value) => { slots[i] = typeof value === 'function' ? value(slots[i]) : value; }];
    },
    useRef(initial) {
      const i = cursor++;
      if (!(i in slots)) slots[i] = { current: initial };
      return slots[i];
    },
    useMemo(factory) { return factory(); },
    useEffect() {},
  };
  return {
    reactStub,
    reset() { slots = []; cursor = 0; },
    render(component, props) {
      cursor = 0;
      return expand(component(props));
    },
  };
}

function expand(node) {
  if (node == null || typeof node !== 'object') return node;
  if (Array.isArray(node)) return node.map(expand);
  if (typeof node.type === 'function') return expand(node.type(node.props ?? {}));
  if (node.props && 'children' in node.props) {
    return { ...node, props: { ...node.props, children: expand(node.props.children) } };
  }
  return node;
}

function collectNodes(node, out = []) {
  if (!node || typeof node !== 'object') return out;
  if (Array.isArray(node)) {
    for (const item of node) collectNodes(item, out);
    return out;
  }
  out.push(node);
  if (node.props && 'children' in node.props) collectNodes(node.props.children, out);
  return out;
}

function findByTestId(tree, testID) {
  return collectNodes(tree).find((node) => node.props?.testID === testID);
}

const commonStubs = (reactStub) => ({
  react: reactStub,
  'react-native': {
    Platform: { OS: 'ios', select: (map) => map.ios ?? map.default },
    View: 'View',
    Text: 'Text',
    TextInput: 'TextInput',
    Pressable: 'Pressable',
    ScrollView: 'ScrollView',
    KeyboardAvoidingView: 'KeyboardAvoidingView',
    StyleSheet: { create: (styles) => styles, flatten: (value) => value },
  },
  'react-native-safe-area-context': {
    SafeAreaView: 'SafeAreaView',
    useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }),
  },
  '@/components/themed-text': {
    ThemedText: ({ children, ...props }) => ({ type: 'Text', props: { ...props, children } }),
  },
  '@/components/readers/readers-ui': {
    ReaderAccessMessage: () => null,
    ReaderActionButton: ({ label, onPress, testID, disabled }) => ({
      type: 'Pressable',
      props: { onPress, testID, disabled, label, children: { type: 'Text', props: { children: label } } },
    }),
    ReaderCard: ({ children }) => ({ type: 'View', props: { children } }),
    ReaderNotice: ({ children }) => ({ type: 'View', props: { children } }),
    ReaderPageHeading: ({ title, subtitle }) => ({ type: 'View', props: { title, subtitle } }),
    ReaderSectionHeading: ({ children }) => ({ type: 'Text', props: { children } }),
    ReadersPage: ({ children }) => ({ type: 'View', props: { children } }),
    readersUiStyles: new Proxy({}, { get: () => ({}) }),
  },
});

// 3. ReadersScreen role gating (Owner vs Co-Parent).
const readersHarness = createHookHarness();
const { ReadersScreen } = loadTsModule('@/components/readers/readers-screen', { stubs: commonStubs(readersHarness.reactStub) });
const samplePeople = [
  { id: 'cp-1', readerId: 'user-cp', email: 'coparent@example.com', displayName: 'Synthetic Co-Parent', status: 'active', role: 'parent', bookshelfIds: ['shelf-1'], storyCount: 2 },
  { id: 'rd-1', readerId: 'user-rd', email: 'reader@example.com', displayName: 'Synthetic Reader', status: 'active', role: 'reader', bookshelfIds: ['shelf-1'], storyCount: 1 },
];

readersHarness.reset();
const ownerReadersTree = readersHarness.render(ReadersScreen, {
  access: 'parent',
  available: true,
  readers: samplePeople,
  ownerReader: { id: 'owner-1', displayName: 'Owner', storyCount: 3 },
  canManageCoParents: true,
  isCoParentViewer: false,
  loading: false,
  canRetryListLoad: false,
  onBack: () => {},
  onInvite: () => {},
  onShareLink: () => {},
  onShareCoParentLink: () => {},
  onRetry: () => {},
  onCancel: () => {},
  onResend: () => {},
  onInviteAgain: () => {},
  onRemove: () => {},
  onViewStories: () => {},
});
assert.ok(findByTestId(ownerReadersTree, 'readers-share-coparent-link'), 'Owner sees Share Co-Parent link button');
assert.ok(findByTestId(ownerReadersTree, 'readers-row-active-action-cp-1'), 'Owner can remove an active Co-Parent');
assert.ok(findByTestId(ownerReadersTree, 'readers-row-active-action-rd-1'), 'Owner can remove an active Reader');

readersHarness.reset();
const coParentReadersTree = readersHarness.render(ReadersScreen, {
  access: 'parent',
  available: true,
  readers: samplePeople,
  ownerReader: { id: 'coparent-2', displayName: 'Co-Parent', storyCount: 0 },
  canManageCoParents: false,
  isCoParentViewer: true,
  loading: false,
  canRetryListLoad: false,
  onBack: () => {},
  onInvite: () => {},
  onShareLink: () => {},
  onRetry: () => {},
  onCancel: () => {},
  onResend: () => {},
  onInviteAgain: () => {},
  onRemove: () => {},
  onViewStories: () => {},
});
assert.equal(findByTestId(coParentReadersTree, 'readers-share-coparent-link'), undefined, 'Co-Parent does not see Share Co-Parent link button');
assert.equal(findByTestId(coParentReadersTree, 'readers-row-active-action-cp-1'), undefined, 'Co-Parent cannot remove another Co-Parent');
assert.ok(findByTestId(coParentReadersTree, 'readers-row-active-action-rd-1'), 'Co-Parent can remove an active Reader');

// 4. InviteReaderScreen role selector and owned-shelf filtering.
const inviteHarness = createHookHarness();
const { InviteReaderScreen } = loadTsModule('@/components/readers/invite-reader-screen', { stubs: commonStubs(inviteHarness.reactStub) });
const sentInvites = [];
const mixedShelves = [
  { id: 'shelf-owned', name: 'Owned Shelf', childName: 'Leo', ownerId: 'owner-1', viewerRole: 'parent', storyCount: 0 },
  { id: 'shelf-coparented', name: 'Co-Parented Shelf', childName: 'Maya', ownerId: 'other-owner', viewerRole: 'parent', storyCount: 0 },
];
const ownerInviteProps = {
  access: 'parent',
  available: true,
  bookshelves: mixedShelves,
  viewerId: 'owner-1',
  initialBookshelfId: 'shelf-owned',
  loadingBookshelves: false,
  onBack: () => {},
  onRetryBookshelves: () => {},
  onSend: async (input) => { sentInvites.push(input); },
};

inviteHarness.reset();
let inviteTree = inviteHarness.render(InviteReaderScreen, ownerInviteProps);
assert.ok(findByTestId(inviteTree, 'invite-role-coparent'), 'Owner sees Co-Parent role option');
assert.ok(findByTestId(inviteTree, 'reader-bookshelf-shelf-coparented'), 'Reader role lists co-parented shelves');

findByTestId(inviteTree, 'invite-role-coparent').props.onPress();
inviteTree = inviteHarness.render(InviteReaderScreen, ownerInviteProps);
assert.equal(findByTestId(inviteTree, 'reader-bookshelf-shelf-coparented'), undefined, 'Co-Parent role filters out non-owned shelves');

findByTestId(inviteTree, 'reader-email').props.onChangeText('spouse@example.com');
inviteTree = inviteHarness.render(InviteReaderScreen, ownerInviteProps);
await findByTestId(inviteTree, 'send-reader-invitation').props.onPress();
assert.deepEqual(sentInvites, [{ email: 'spouse@example.com', bookshelfIds: ['shelf-owned'], role: 'parent' }]);

inviteHarness.reset();
const coParentOnlyInviteTree = inviteHarness.render(InviteReaderScreen, {
  ...ownerInviteProps,
  bookshelves: [mixedShelves[1]],
  viewerId: 'coparent-1',
  initialBookshelfId: 'shelf-coparented',
});
assert.equal(findByTestId(coParentOnlyInviteTree, 'invite-role-coparent'), undefined, 'Co-Parent without owned shelves does not see Co-Parent role option');

// 5. ChildSettingsScreen hides Delete Bookshelf & Co-Parent invite from Co-Parents while keeping them for Owners.
const previousReadersFlag = process.env.EXPO_PUBLIC_READERS;
process.env.EXPO_PUBLIC_READERS = 'on';
try {
  function renderChildSettings(viewerId, shelfOwnerId) {
    const harness = createHookHarness();
    const { ChildSettingsScreen } = loadTsModule('@/components/settings/child-settings-screen', {
      stubs: {
        ...commonStubs(harness.reactStub),
        'expo-router': { router: { replace: () => {} } },
        '@/data/client-failure-reporting': { reportClientFailure: () => {} },
        '@/auth/auth-provider': {
          useAuth: () => ({
            provider: 'supabase',
            session: { identity: { id: viewerId, role: 'parent', bookshelfRoles: { 'shelf-1': 'parent' } } },
            refresh: async () => {},
          }),
        },
        '@/components/avatar/child-avatar': { ChildAvatar: () => null },
        '@/components/parent-setup/family-avatar-choice': { FamilyAvatarChoice: () => null },
        '@/components/confirm': { confirmRemoveReader: async () => true },
        '@/components/player/player-buttons': {
          PlayerButton: ({ label, testID, onPress, disabled }) => ({
            type: 'Pressable',
            props: { testID, onPress, disabled, label },
          }),
        },
        '@/components/settings/child-photo-picker': { ChildPhotoPicker: () => null },
        '@/components/ui/bookplate-card': { BookplateCard: ({ children, testID }) => ({ type: 'View', props: { testID, children } }) },
        '@/components/ui/notice-banner': { NoticeBanner: ({ children }) => ({ type: 'View', props: { children } }) },
        '@/components/ui/paper-wash': { PaperWash: () => null },
        '@/data': {
          familyRepository: {
            updateChildBookshelf: async () => ({}),
            deleteChildBookshelf: async () => {},
          },
          invalidateLibraryRemoteCache: () => {},
          useAppStories: () => ({
            hydrated: true,
            retryLoad: async () => {},
            repository: {
              getBookshelf: () => ({
                id: 'shelf-1',
                childId: 'child-1',
                childName: 'Leo',
                name: 'Leo’s Bookshelf',
                ownerId: shelfOwnerId,
                viewerRole: 'parent',
                storyCount: 0,
              }),
            },
          }),
        },
        '@/data/child-photo-storage': {
          clearChildPhoto: async () => {},
          clearChildPhotoUrlCache: () => {},
          uploadChildPhoto: async () => 'path',
        },
        '@/data/reader-invitation-repository': {
          readerInvitationRepository: {
            listForBookshelf: async () => [],
            cancel: async () => {},
            removeReader: async () => {},
          },
        },
        '@/lib/share-bookshelf-invite-link': {
          shareBookshelfInviteLink: async () => ({ outcome: 'shared', message: 'Invite link ready.' }),
        },
      },
    });
    return harness.render(ChildSettingsScreen, { bookshelfId: 'shelf-1' });
  }

  const ownerSettings = renderChildSettings('owner-1', 'owner-1');
  assert.ok(findByTestId(ownerSettings, 'child-settings-share-coparent-link'), 'Owner sees Share Co-Parent invite link in Child Settings');
  assert.ok(findByTestId(ownerSettings, 'delete-bookshelf-section'), 'Owner sees Delete Bookshelf in Child Settings');

  const coParentSettings = renderChildSettings('coparent-1', 'owner-1');
  assert.ok(findByTestId(coParentSettings, 'child-settings-save'), 'Co-Parent can edit child settings');
  assert.ok(findByTestId(coParentSettings, 'child-settings-share-link'), 'Co-Parent can share Reader invite links');
  assert.ok(findByTestId(coParentSettings, 'child-settings-coparent-notice'), 'Co-Parent sees calm Co-Parent access note');
  assert.equal(findByTestId(coParentSettings, 'child-settings-share-coparent-link'), undefined, 'Co-Parent does not see Share Co-Parent invite link');
  assert.equal(findByTestId(coParentSettings, 'delete-bookshelf-section'), undefined, 'Co-Parent does not see Delete Bookshelf');
} finally {
  if (previousReadersFlag === undefined) delete process.env.EXPO_PUBLIC_READERS;
  else process.env.EXPO_PUBLIC_READERS = previousReadersFlag;
}

// 6. Verify migration + edge functions contract markers.
const migrationSql = await readFile(new URL('../../../supabase/migrations/0030_co_parent_admin.sql', import.meta.url), 'utf8');
assert.match(migrationSql, /invited_role text not null default 'reader'/);
assert.match(migrationSql, /private\.is_user_bookshelf_parent/);
assert.match(migrationSql, /private\.can_user_manage_invitation/);
assert.match(migrationSql, /b\.owner_id = invite\.created_by/);

const handlerSource = await readFile(new URL('../../../supabase/functions/reader-invitations/handler.ts', import.meta.url), 'utf8');
assert.match(handlerSource, /Only the Bookshelf owner can invite a Co-Parent/);
assert.match(handlerSource, /target_invited_role: 'parent'/);

const previewSource = await readFile(new URL('../../../supabase/functions/reader-invitation-preview/handler.ts', import.meta.url), 'utf8');
assert.match(previewSource, /invitedRole: 'parent'/);

console.log('Co-Parent admin tests passed.');
