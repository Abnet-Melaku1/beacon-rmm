import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { ApiError, createApiClient, type LockRunner, NotLoggedInError } from './client.js';

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

const tokenResponse = (token: string) =>
  json(200, { accessToken: token, tokenType: 'Bearer', expiresIn: 900 });

const itemSchema = z.object({ name: z.string() });

interface Call {
  readonly path: string;
  readonly authorization: string | undefined;
}

/**
 * A fake API: `refresh` decides the next refresh answer, `resource` answers everything else and can
 * look at the access token it was sent.
 */
function fakeApi(handlers: {
  refresh?: () => Response;
  resource?: (authorization: string | undefined) => Response;
}) {
  const calls: Call[] = [];
  const fetch = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
    const path = input instanceof Request ? input.url : String(input);
    const headers = new Headers(init?.headers);
    const authorization = headers.get('authorization') ?? undefined;
    calls.push({ path, authorization });
    if (path === '/v1/auth/refresh') {
      return Promise.resolve((handlers.refresh ?? (() => tokenResponse('fresh')))());
    }
    return Promise.resolve(
      (handlers.resource ?? (() => json(200, { name: 'web-01' })))(authorization),
    );
  });
  return { fetch, calls, paths: () => calls.map((call) => call.path) };
}

describe('api client', () => {
  it('restores the session from the cookie before the first request', async () => {
    const api = fakeApi({});
    const client = createApiClient({ fetch: api.fetch });

    await expect(client.request('/v1/item', itemSchema)).resolves.toEqual({ name: 'web-01' });

    expect(api.calls).toEqual([
      { path: '/v1/auth/refresh', authorization: undefined },
      { path: '/v1/item', authorization: 'Bearer fresh' },
    ]);
  });

  it('is not logged in when there is no session to restore', async () => {
    const api = fakeApi({ refresh: () => json(401, { detail: 'log in again' }) });
    const client = createApiClient({ fetch: api.fetch });

    await expect(client.request('/v1/item', itemSchema)).rejects.toBeInstanceOf(NotLoggedInError);
    expect(api.paths()).toEqual(['/v1/auth/refresh']);
  });

  it('refreshes an expired access token once and retries', async () => {
    let issued = 0;
    const api = fakeApi({
      refresh: () => tokenResponse(`token-${String(++issued)}`),
      // Only the second token is still valid.
      resource: (authorization) =>
        authorization === 'Bearer token-2' ? json(200, { name: 'web-01' }) : json(401, {}),
    });
    const client = createApiClient({ fetch: api.fetch });

    await expect(client.request('/v1/item', itemSchema)).resolves.toEqual({ name: 'web-01' });
    expect(api.paths()).toEqual(['/v1/auth/refresh', '/v1/item', '/v1/auth/refresh', '/v1/item']);
  });

  it('shares one refresh between requests that need it at the same time', async () => {
    const api = fakeApi({});
    const client = createApiClient({ fetch: api.fetch });

    await Promise.all([
      client.request('/v1/a', itemSchema),
      client.request('/v1/b', itemSchema),
      client.request('/v1/c', itemSchema),
    ]);

    expect(api.paths().filter((path) => path === '/v1/auth/refresh')).toHaveLength(1);
  });

  it('refreshes while holding the cross-tab lock', async () => {
    const held: string[] = [];
    const lock: LockRunner = async (name, task) => {
      held.push(name);
      return task();
    };
    const client = createApiClient({ fetch: fakeApi({}).fetch, lock });

    await client.request('/v1/item', itemSchema);

    expect(held).toEqual(['beacon-refresh']);
  });

  it('is not logged in when the refreshed token is refused too', async () => {
    const api = fakeApi({ resource: () => json(401, {}) });
    const client = createApiClient({ fetch: api.fetch });

    await expect(client.request('/v1/item', itemSchema)).rejects.toBeInstanceOf(NotLoggedInError);
  });

  it('turns an error response into an ApiError with its detail', async () => {
    const api = fakeApi({
      resource: () => json(503, { title: 'Service Unavailable', detail: 'try again shortly' }),
    });
    const client = createApiClient({ fetch: api.fetch });

    await expect(client.request('/v1/item', itemSchema)).rejects.toEqual(
      new ApiError(503, 'try again shortly'),
    );
  });

  it('rejects a response that does not match the schema', async () => {
    const api = fakeApi({ resource: () => json(200, { name: 42 }) });
    const client = createApiClient({ fetch: api.fetch });

    await expect(client.request('/v1/item', itemSchema)).rejects.toBeInstanceOf(z.ZodError);
  });

  it('logs in with the password and then uses the issued token', async () => {
    const api = fakeApi({});
    api.fetch.mockImplementationOnce(() => Promise.resolve(tokenResponse('from-login')));
    const client = createApiClient({ fetch: api.fetch });

    await client.login('ada@example.com', 'secret');
    await client.request('/v1/item', itemSchema);

    // The login call itself is the mocked one, so only the request shows: no refresh was needed.
    expect(api.calls).toEqual([{ path: '/v1/item', authorization: 'Bearer from-login' }]);
  });

  it('reports a refused login with the server message', async () => {
    const api = fakeApi({});
    api.fetch.mockImplementationOnce(() =>
      Promise.resolve(json(401, { detail: 'The email or password is incorrect' })),
    );
    const client = createApiClient({ fetch: api.fetch });

    await expect(client.login('ada@example.com', 'wrong')).rejects.toEqual(
      new ApiError(401, 'The email or password is incorrect'),
    );
  });

  it('hands out its token, and a new one when asked to renew', async () => {
    let issued = 0;
    const api = fakeApi({ refresh: () => tokenResponse(`token-${String(++issued)}`) });
    const client = createApiClient({ fetch: api.fetch });

    await expect(client.token()).resolves.toBe('token-1');
    await expect(client.token()).resolves.toBe('token-1');
    await expect(client.token({ renew: true })).resolves.toBe('token-2');
    expect(api.paths()).toEqual(['/v1/auth/refresh', '/v1/auth/refresh']);
  });

  it('has no token to hand out when the session is gone', async () => {
    const api = fakeApi({ refresh: () => json(401, { detail: 'log in again' }) });
    const client = createApiClient({ fetch: api.fetch });

    await expect(client.token()).rejects.toBeInstanceOf(NotLoggedInError);
  });

  it('forgets the access token on logout', async () => {
    const api = fakeApi({});
    const client = createApiClient({ fetch: api.fetch });
    await client.request('/v1/item', itemSchema);

    await client.logout();
    api.calls.length = 0;
    await client.request('/v1/item', itemSchema);

    // The next request had to restore a session instead of reusing the old token.
    expect(api.paths()).toEqual(['/v1/auth/refresh', '/v1/item']);
  });
});
