import { createAccountDeletionHandler } from './handler.ts';

function assertEquals(actual: unknown, expected: unknown): void {
  if (JSON.stringify(actual) !== JSON.stringify(expected)) {
    throw new Error('Expected ' + JSON.stringify(expected) + ', received ' + JSON.stringify(actual));
  }
}

const userId = '11111111-1111-4111-8111-111111111111';
const env = {
  SUPABASE_URL: 'https://synthetic.supabase.co',
  SUPABASE_PUBLISHABLE_KEY: 'synthetic-publishable-key',
  SUPABASE_SERVICE_ROLE_KEY: 'synthetic-service-role-key',
  ACCOUNT_DELETION_ALLOWED_ORIGIN: 'https://story.peaces.lol,https://family-story-app.pages.dev',
};

Deno.test('Account deletion prepares data and deletes the caller Auth user', async () => {
  const calls: string[] = [];
  const fetcher: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    calls.push(`${init?.method ?? 'GET'} ${url.pathname}`);
    if (url.pathname === '/auth/v1/user') return Response.json({ id: userId, email_confirmed_at: '2026-01-01T00:00:00Z' });
    if (url.pathname === '/rest/v1/rpc/prepare_account_deletion') {
      assertEquals(JSON.parse(String(init?.body)), { target_user_id: userId, delete_my_stories: true });
      return Response.json({ deletedBookshelves: 1, deletedStories: 2, preservedStories: 0 });
    }
    if (url.pathname === `/auth/v1/admin/users/${userId}` && init?.method === 'DELETE') {
      return Response.json({});
    }
    throw new Error('Unexpected ' + url.pathname);
  };
  const response = await createAccountDeletionHandler(env, fetcher)(new Request('https://edge.example.test/account-deletion', {
    method: 'POST',
    headers: {
      origin: 'https://family-story-app.pages.dev',
      authorization: 'Bearer synthetic-user-jwt',
      'content-type': 'application/json',
    },
    body: JSON.stringify({ deleteMyStories: true }),
  }));
  assertEquals(response.status, 200);
  assertEquals(response.headers.get('access-control-allow-origin'), 'https://family-story-app.pages.dev');
  assertEquals(await response.json(), { deleted: true });
  assertEquals(calls, [
    'GET /auth/v1/user',
    'POST /rest/v1/rpc/prepare_account_deletion',
    `DELETE /auth/v1/admin/users/${userId}`,
  ]);
});

Deno.test('Account deletion rejects disallowed origins, missing auth, and unknown keys', async () => {
  const handler = createAccountDeletionHandler(env, async () => {
    throw new Error('Unexpected fetch');
  });
  const badOrigin = await handler(new Request('https://edge.example.test/account-deletion', {
    method: 'POST',
    headers: { origin: 'https://evil.example.test', authorization: 'Bearer x' },
  }));
  assertEquals(badOrigin.status, 403);
  const noAuth = await handler(new Request('https://edge.example.test/account-deletion', { method: 'POST' }));
  assertEquals(noAuth.status, 401);
  const badBody = await handler(new Request('https://edge.example.test/account-deletion', {
    method: 'POST',
    headers: { authorization: 'Bearer x', 'content-type': 'application/json' },
    body: JSON.stringify({ userId: 'other' }),
  }));
  assertEquals(badBody.status, 400);
});
