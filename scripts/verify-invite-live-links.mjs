#!/usr/bin/env node
/**
 * Read-only verification of the deployed Cloudflare Pages association host
 * (default: https://story.peaces.lol). Sends no real invitation tokens or secrets.
 */
import assert from 'node:assert/strict';

const baseUrl = (process.argv[2] || 'https://story.peaces.lol').replace(/\/+$/, '');
const expectedAppId = 'T2TFJL5T26.com.alipeace.familystory';
const expectedClipId = `${expectedAppId}.ReaderClip`;

async function run() {
  // 1. AASA file
  const aasaRes = await fetch(`${baseUrl}/.well-known/apple-app-site-association`, { redirect: 'manual' });
  assert.equal(aasaRes.status, 200, `AASA expected 200, got ${aasaRes.status}`);
  assert.match(aasaRes.headers.get('content-type') || '', /application\/json/i, 'AASA must be application/json');
  const aasa = await aasaRes.json();
  assert.deepEqual(aasa.appclips?.apps, [expectedClipId], 'AASA appclips must list ReaderClip');
  const detail = aasa.applinks?.details?.[0];
  assert.ok(detail?.appIDs?.includes(expectedAppId), 'AASA applinks must include parent appID');
  const paths = (detail?.components || []).map((c) => c['/']);
  for (const required of ['/invite', '/invite/', '/auth/callback', '/auth/callback/']) {
    assert.ok(paths.includes(required), `AASA applinks missing ${required}`);
  }

  // 2. /invite redirect preserves fragment and drops queries
  const inviteRedirect = await fetch(`${baseUrl}/invite`, { redirect: 'manual' });
  assert.equal(inviteRedirect.status, 302, `/invite expected 302, got ${inviteRedirect.status}`);
  assert.equal(inviteRedirect.headers.get('location'), '/invite/');
  assert.match(inviteRedirect.headers.get('cache-control') || '', /no-store/i);

  // 3. /invite/ app-only landing page + CSP
  const invitePage = await fetch(`${baseUrl}/invite/`, { redirect: 'manual' });
  assert.equal(invitePage.status, 200, `/invite/ expected 200, got ${invitePage.status}`);
  assert.match(invitePage.headers.get('content-security-policy') || '', /default-src 'none'/);
  const inviteHtml = await invitePage.text();
  assert.doesNotMatch(inviteHtml, /Continue in browser/i, '/invite/ must stay app-only');

  // 4. /auth/callback redirect still intact
  const cbRedirect = await fetch(`${baseUrl}/auth/callback`, { redirect: 'manual' });
  assert.equal(cbRedirect.status, 302, `/auth/callback expected 302, got ${cbRedirect.status}`);
  assert.equal(cbRedirect.headers.get('location'), '/auth/callback/');

  // 5. Pages Function /api/invite-preview is deployed (not static-only)
  const previewRes = await fetch(`${baseUrl}/api/invite-preview`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ token: 'short' }),
  });
  assert.equal(previewRes.status, 200, `/api/invite-preview expected 200 for malformed synthetic token, got ${previewRes.status}`);
  assert.deepEqual(await previewRes.json(), { valid: false });

  console.log(`Live link host verified cleanly at ${baseUrl}`);
}

run().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
