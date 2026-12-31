import { test, expect } from '@playwright/test';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { resolve } from 'node:path';
import { onRequest } from '../../../web/links/functions/auth/callback';
import { onRequest as onInviteRequest } from '../../../web/links/functions/invite';

// Exercise the separate Pages project that the exported Expo routes bypass.
test('Email return separates sign-in from invitation preview', async ({ page }) => {
  const html = readFileSync(resolve(__dirname, '../../../web/links/auth/callback/index.html'), 'utf8');
  const inviteHtml = readFileSync(resolve(__dirname, '../../../web/links/invite/index.html'), 'utf8');
  let previews = 0;
  let previewStatus = 200;
  let previewPayload = { valid: true, childName: 'Synthetic Private Child' };
  const server = createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    if (url.pathname === '/api/app-store') return res.end('{}');
    if (url.pathname === '/api/invite-preview') {
      previews++;
      res.writeHead(previewStatus, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify(previewPayload));
    }
    if (/^\/invite\/?$/.test(url.pathname)) {
      const response = await onInviteRequest({
        request: new Request(url),
        next: async () => new Response(inviteHtml, { headers: { 'Content-Type': 'text/html' } }),
      });
      return res.writeHead(response.status, Object.fromEntries(response.headers)).end(await response.text());
    }
    if (!/^\/auth\/callback\/?$/.test(url.pathname)) return res.writeHead(404).end();
    const response = await onRequest({
      request: new Request(url),
      next: async () => new Response(html, { headers: { 'Content-Type': 'text/html' } }),
    });
    res.writeHead(response.status, Object.fromEntries(response.headers)).end(await response.text());
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Missing test port');
    const base = 'http://127.0.0.1:' + address.port + '/auth/callback';
    await page.goto(base + '?code=synthetic-code');
    await expect(page).toHaveURL(base + '/');
    await expect(page.getByRole('button', { name: 'Open Storytime' })).toBeVisible();
    for (const suffix of ['?token_hash=test&type=magiclink', '?error_code=otp_expired', '?code=a&code=b']) {
      await page.goto(base + suffix);
      await expect(page).toHaveURL(base + '/');
      await expect(page.getByText(/request a new email/i)).toBeVisible();
      await expect(page.getByRole('button')).toHaveCount(0);
    }
    expect(previews).toBe(0);
    await page.goto(base + '#token=' + 'a'.repeat(64));
    await expect.poll(() => previews).toBe(1);
    await expect(page.getByRole('button', { name: 'Open in Storytime' })).toBeVisible();
    await expect(page.locator('body')).not.toContainText('Synthetic Private Child');
    previewStatus = 503;
    previewPayload = { valid: false, unavailable: true };
    await page.goto(base + '#token=' + 'b'.repeat(64));
    await expect.poll(() => previews).toBe(2);
    await expect(page.getByRole('button', { name: 'Open in Storytime' })).toBeVisible();
    await expect(page.locator('body')).not.toContainText('no longer available');
    await page.goto(base);
    await expect(page.locator('#open-app')).toBeHidden();

    // Verify dedicated /invite route stays app-only and preserves fragment across 302.
    const inviteBase = 'http://127.0.0.1:' + address.port + '/invite';
    previewStatus = 200;
    previewPayload = { valid: true, childName: 'Synthetic Private Child' };
    await page.goto(inviteBase + '#token=' + 'c'.repeat(64));
    await expect(page).toHaveURL(inviteBase + '/');
    await expect.poll(() => previews).toBe(3);
    await expect(page.getByRole('button', { name: 'Already installed? Open Storytime' })).toBeVisible();
    await expect(page.locator('body')).not.toContainText('Synthetic Private Child');
    await expect(page.locator('body')).not.toContainText('Continue in browser');
  } finally {
    server.close();
  }
});
