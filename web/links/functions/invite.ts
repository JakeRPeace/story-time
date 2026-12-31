/**
 * Reader invitations use /invite so iOS can launch the Reader App Clip without
 * affecting magic-link sign-in on /auth/callback. A browser retains the #token=
 * fragment across the temporary redirect while dropping any query parameters.
 */
export async function onRequest({ request, next }: {
  request: Request;
  next: () => Promise<Response>;
}): Promise<Response> {
  const url = new URL(request.url);
  if (url.pathname.endsWith('/') && !url.search) return next();
  return new Response(null, {
    status: 302,
    headers: {
      Location: '/invite/',
      'Cache-Control': 'no-store',
      'Referrer-Policy': 'no-referrer',
    },
  });
}
