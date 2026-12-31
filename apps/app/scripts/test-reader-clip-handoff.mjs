import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { DEFAULT_STUBS, loadTsModule } from './ts-test-loader.mjs';

const tokenA = 'a'.repeat(64);
const tokenB = 'b'.repeat(64);

const pending = loadTsModule('@/auth/pending-invitation');
const authRedirect = loadTsModule('@/auth/auth-redirect');
const handoff = loadTsModule('@/auth/reader-clip-handoff', {
  stubs: {
    expo: { requireOptionalNativeModule: () => null },
    'react-native': { ...DEFAULT_STUBS['react-native'], Platform: { OS: 'ios' } },
    '@/auth/auth-redirect': authRedirect,
    '@/auth/pending-invitation': pending,
  },
});

// 1. Strict fragment parsing for /invite
assert.equal(pending.parseStrictInvitationFragment(`#token=${tokenA}`), tokenA);
assert.equal(pending.parseStrictInvitationFragment(`token=${tokenA}`), tokenA);
for (const bad of [
  undefined,
  '',
  '#',
  `#token=${tokenA}&extra=1`,
  `#token=${tokenA}&token=${tokenB}`,
  `#token=${tokenA.toUpperCase()}`,
  `#token=${tokenA.slice(0, 63)}`,
  `#token=${tokenA}a`,
  `?token=${tokenA}`,
  `#token=%61${tokenA.slice(1)}`,
]) {
  assert.equal(pending.parseStrictInvitationFragment(bad), undefined, `rejects ${String(bad)}`);
}

// 2. Initial URL detection for explicit incoming links
assert.equal(handoff.hasExplicitAuthOrInviteUrl(`https://story.peaces.lol/invite#token=${tokenA}`), true);
assert.equal(handoff.hasExplicitAuthOrInviteUrl(`https://story.peaces.lol/invite/#token=${tokenA}`), true);
assert.equal(handoff.hasExplicitAuthOrInviteUrl(`https://story.peaces.lol/auth/callback?code=synthetic`), true);
assert.equal(handoff.hasExplicitAuthOrInviteUrl(`com.alipeace.familystory:///invite#token=${tokenA}`), true);
assert.equal(handoff.hasExplicitAuthOrInviteUrl(`com.alipeace.familystory://invite#token=${tokenA}`), true);
assert.equal(handoff.hasExplicitAuthOrInviteUrl('https://story.peaces.lol/'), false);
assert.equal(handoff.hasExplicitAuthOrInviteUrl('https://story.peaces.lol/invite'), false);
assert.equal(handoff.hasExplicitAuthOrInviteUrl(null), false);

// 3. Crash-safe App Clip Keychain import sequence
function makeStorage(initial) {
  const map = new Map();
  if (initial !== undefined) map.set('family-story.pending-invitation', initial);
  return {
    map,
    failWrite: false,
    dropWrite: false,
    getItem(k) { return map.get(k) ?? null; },
    setItem(k, v) {
      if (this.failWrite) throw new Error('disk full');
      if (this.dropWrite) return;
      map.set(k, v);
    },
    removeItem(k) { map.delete(k); },
  };
}

function makeNativeClip(initialToken) {
  let current = initialToken ? { token: initialToken, savedAtMs: 1_000 } : null;
  let ackCalls = 0;
  let locked = false;
  return {
    get current() { return current; },
    set current(v) { current = v; },
    get ackCalls() { return ackCalls; },
    set locked(v) { locked = v; },
    async peekPendingInvitation() {
      if (locked) throw new Error('keychain locked');
      return current;
    },
    async acknowledgePendingInvitation(expected) {
      ackCalls += 1;
      if (current && current.token === expected) {
        current = null;
        return true;
      }
      return !current;
    },
    async clearPendingInvitation() {
      current = null;
      return true;
    },
  };
}

// 3a. Fresh import: persist first, acknowledge matching item second, navigate internally.
{
  const storage = makeStorage();
  const native = makeNativeClip(tokenA);
  let navigated = 0;
  const outcome = await handoff.importAppClipInvitation({
    readersEnabled: true,
    isAuthOrInviteRoute: false,
    hasExplicitIncomingLink: false,
    storage,
    nativeModule: native,
    now: () => 2_000,
    onImported: () => { navigated += 1; },
  });
  assert.equal(outcome, 'imported');
  assert.equal(navigated, 1);
  assert.equal(native.current, null, 'Clip item acknowledged after persistence');
  assert.equal(native.ackCalls, 1);
  assert.equal(await pending.loadPendingInvitation(storage, 2_001), tokenA);
}

// 3b. Failed write preserves Clip Keychain item and does not navigate.
{
  const storage = makeStorage();
  storage.failWrite = true;
  const native = makeNativeClip(tokenA);
  let navigated = 0;
  const outcome = await handoff.importAppClipInvitation({
    readersEnabled: true,
    isAuthOrInviteRoute: false,
    storage,
    nativeModule: native,
    now: () => 2_000,
    onImported: () => { navigated += 1; },
  });
  assert.equal(outcome, 'retry');
  assert.equal(navigated, 0);
  assert.equal(native.current?.token, tokenA, 'failed write preserves source');
  assert.equal(native.ackCalls, 0);
}

// 3c. Dropped write (missing read-back) preserves Clip Keychain item.
{
  const storage = makeStorage();
  storage.dropWrite = true;
  const native = makeNativeClip(tokenA);
  let navigated = 0;
  const outcome = await handoff.importAppClipInvitation({
    readersEnabled: true,
    isAuthOrInviteRoute: false,
    storage,
    nativeModule: native,
    now: () => 2_000,
    onImported: () => { navigated += 1; },
  });
  assert.equal(outcome, 'retry');
  assert.equal(navigated, 0);
  assert.equal(native.current?.token, tokenA);
  assert.equal(native.ackCalls, 0);
}

// 3d. Crash recovery: token already persisted in SecureStore, Clip item still unacknowledged.
{
  const storage = makeStorage();
  await pending.savePendingInvitation(tokenA, storage, 2_000);
  const native = makeNativeClip(tokenA);
  let navigated = 0;
  const outcome = await handoff.importAppClipInvitation({
    readersEnabled: true,
    isAuthOrInviteRoute: false,
    storage,
    nativeModule: native,
    now: () => 2_001,
    onImported: () => { navigated += 1; },
  });
  assert.equal(outcome, 'resumed');
  assert.equal(navigated, 1);
  assert.equal(native.current, null, 'crash recovery acknowledges the matching Clip item');
}

// 3e. Explicit incoming link, active auth route, existing different invite, Readers off, locked Keychain.
{
  const storage = makeStorage();
  const native = makeNativeClip(tokenA);
  let navigated = 0;
  assert.equal(await handoff.importAppClipInvitation({
    readersEnabled: true, isAuthOrInviteRoute: true, storage, nativeModule: native, now: () => 2_000,
    onImported: () => { navigated += 1; },
  }), 'deferred');
  assert.equal(await handoff.importAppClipInvitation({
    readersEnabled: true, isAuthOrInviteRoute: false, hasExplicitIncomingLink: true, storage, nativeModule: native, now: () => 2_000,
    onImported: () => { navigated += 1; },
  }), 'deferred');
  assert.equal(await handoff.importAppClipInvitation({
    readersEnabled: false, isAuthOrInviteRoute: false, storage, nativeModule: native, now: () => 2_000,
    onImported: () => { navigated += 1; },
  }), 'disabled');

  await pending.savePendingInvitation(tokenB, storage, 2_000);
  assert.equal(await handoff.importAppClipInvitation({
    readersEnabled: true, isAuthOrInviteRoute: false, storage, nativeModule: native, now: () => 2_001,
    onImported: () => { navigated += 1; },
  }), 'deferred', 'Clip item never overwrites a different explicit pending invitation');
  assert.equal(await pending.loadPendingInvitation(storage, 2_002), tokenB);
  assert.equal(native.current?.token, tokenA);

  await pending.clearPendingInvitation(storage);
  native.locked = true;
  assert.equal(await handoff.importAppClipInvitation({
    readersEnabled: true, isAuthOrInviteRoute: false, storage, nativeModule: native, now: () => 2_002,
    onImported: () => { navigated += 1; },
  }), 'retry', 'locked Keychain retries without deleting source');
  assert.equal(navigated, 0);
}

// 3f. Sign-out epoch change mid-import cancels navigation.
{
  const storage = makeStorage();
  let epoch = 10;
  let navigated = 0;
  const native = {
    async peekPendingInvitation() {
      epoch = 11; // Simulated sign-out while reading Keychain.
      return { token: tokenA, savedAtMs: 1_000 };
    },
    async acknowledgePendingInvitation() { throw new Error('must not acknowledge stale import'); },
    async clearPendingInvitation() { return true; },
  };
  const outcome = await handoff.importAppClipInvitation({
    readersEnabled: true,
    isAuthOrInviteRoute: false,
    storage,
    nativeModule: native,
    getEpoch: () => epoch,
    now: () => 2_000,
    onImported: () => { navigated += 1; },
  });
  assert.equal(outcome, 'stale');
  assert.equal(navigated, 0);
  assert.equal(storage.map.size, 0);
}

// 4. Bound explicit acceptance intent (Phase 5)
{
  const storage = makeStorage();
  const baseNow = 10_000;

  // Without explicit opt-in, sendSignInLink does NOT store acceptanceIntent (never infers consent).
  await pending.sendSignInLink({
    token: tokenA,
    email: 'Reader@Example.com',
    sending: false,
    getEpoch: pending.getPendingInvitationEpoch,
    getClient: async () => ({ auth: { signInWithOtp: async () => ({ error: null }) } }),
    getStorage: () => storage,
    resolveCallback: () => 'https://story.peaces.lol/auth/callback',
    now: () => baseNow,
    setSending() {}, setError() {}, setSent() {}, setInviteSignIn() {}, clearCode() {},
  });
  const withoutIntent = await pending.loadPendingInvitationEntry(storage, baseNow + 100);
  assert.equal(withoutIntent?.token, tokenA);
  assert.equal(withoutIntent?.acceptanceIntent, undefined);
  assert.equal(pending.matchesBoundAcceptanceIntent({
    entry: withoutIntent,
    activeToken: tokenA,
    authenticatedEmail: 'reader@example.com',
    emailConfirmed: true,
    now: baseNow + 100,
  }), false, 'never infers acceptance consent from sign-in alone');

  // With explicit opt-in, intent is bound strictly to (tokenA, reader@example.com).
  await pending.sendSignInLink({
    token: tokenA,
    email: ' Reader@Example.com ',
    sending: false,
    acceptAfterVerification: true,
    getEpoch: pending.getPendingInvitationEpoch,
    getClient: async () => ({ auth: { signInWithOtp: async () => ({ error: null }) } }),
    getStorage: () => storage,
    resolveCallback: () => 'https://story.peaces.lol/auth/callback',
    now: () => baseNow,
    setSending() {}, setError() {}, setSent() {}, setInviteSignIn() {}, clearCode() {},
  });
  const withIntent = await pending.loadPendingInvitationEntry(storage, baseNow + 100);
  assert.deepEqual(withIntent?.acceptanceIntent, { email: 'reader@example.com', requestedAt: baseNow });

  assert.equal(pending.matchesBoundAcceptanceIntent({
    entry: withIntent,
    activeToken: tokenA,
    authenticatedEmail: 'READER@example.com',
    emailConfirmed: true,
    now: baseNow + 100,
  }), true, 'matching verified email satisfies bound intent');

  assert.equal(pending.matchesBoundAcceptanceIntent({
    entry: withIntent,
    activeToken: tokenA,
    authenticatedEmail: 'reader@example.com',
    emailConfirmed: false,
    now: baseNow + 100,
  }), false, 'unconfirmed email never satisfies bound intent');

  assert.equal(pending.matchesBoundAcceptanceIntent({
    entry: withIntent,
    activeToken: tokenA,
    authenticatedEmail: 'other@example.com',
    emailConfirmed: true,
    now: baseNow + 100,
  }), false, 'account change cancels bound intent');

  assert.equal(pending.matchesBoundAcceptanceIntent({
    entry: withIntent,
    activeToken: tokenB,
    authenticatedEmail: 'reader@example.com',
    emailConfirmed: true,
    now: baseNow + 100,
  }), false, 'invitation replacement cancels bound intent');

  assert.equal(pending.matchesBoundAcceptanceIntent({
    entry: withIntent,
    activeToken: tokenA,
    authenticatedEmail: 'reader@example.com',
    emailConfirmed: true,
    now: baseNow + 60 * 60 * 1000 + 1,
  }), false, 'expiry cancels bound intent');

  // Sign-out clears both pending token and bound intent.
  await pending.clearPendingInvitationOnSignOut(storage);
  assert.equal(await pending.loadPendingInvitationEntry(storage, baseNow + 100), undefined);
}

// 5. Verify dedicated /invite route never forwards token in route params.
const inviteScreenSource = await readFile(new URL('../src/app/invite.tsx', import.meta.url), 'utf8');
assert.match(inviteScreenSource, /router\.replace\('\/auth\/callback'\)/);
assert.doesNotMatch(inviteScreenSource, /pathname:\s*'\/auth\/callback',\s*params:/);
assert.match(inviteScreenSource, /parseStrictInvitationFragment/);

console.log('Reader Clip handoff, strict invite parsing, and bound acceptance intent tests passed.');
