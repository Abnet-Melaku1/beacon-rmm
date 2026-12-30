import { loginResponseSchema } from '@beacon/shared';
import { z } from 'zod';

/** The API answered with an error (RFC 9457 problem details). `detail` is safe to show. */
export class ApiError extends Error {
  override readonly name = 'ApiError';

  constructor(
    readonly status: number,
    readonly detail: string,
  ) {
    super(`${String(status)}: ${detail}`);
  }
}

/** There is no session, or it ended: the user has to log in. */
export class NotLoggedInError extends Error {
  override readonly name = 'NotLoggedInError';
}

/** Runs `task` while holding the named lock, so only one caller at a time runs it. */
export type LockRunner = <T>(name: string, task: () => Promise<T>) => Promise<T>;

/**
 * A Web Lock is held across every tab of this origin. Refreshing uses up the refresh token, so two
 * tabs refreshing at once would look like a stolen token and end the session (ADR-0003).
 */
export const webLock: LockRunner = (name, task) =>
  // Locks need a secure context (HTTPS or localhost); without them, this tab still runs one at a time.
  typeof navigator !== 'undefined' && 'locks' in navigator
    ? navigator.locks.request(name, task)
    : task();

export interface ApiClientOptions {
  readonly fetch?: typeof fetch;
  readonly lock?: LockRunner;
}

const problemSchema = z.object({ detail: z.string() });

async function toApiError(response: Response): Promise<ApiError> {
  const body: unknown = await response.json().catch(() => undefined);
  const problem = problemSchema.safeParse(body);
  return new ApiError(
    response.status,
    problem.success ? problem.data.detail : response.statusText || 'Request failed',
  );
}

export function createApiClient({
  fetch: send = globalThis.fetch.bind(globalThis),
  lock = webLock,
}: ApiClientOptions = {}) {
  // Memory only: gone on reload, unreadable by other pages, and the cookie restores it.
  let accessToken: string | null = null;
  // Requests that see a 401 at the same moment wait for one refresh instead of starting their own.
  let refreshing: Promise<boolean> | null = null;

  const refresh = (): Promise<boolean> => {
    refreshing ??= lock('beacon-refresh', async () => {
      const response = await send('/v1/auth/refresh', { method: 'POST' });
      if (!response.ok) {
        accessToken = null;
        return false;
      }
      accessToken = loginResponseSchema.parse(await response.json()).accessToken;
      return true;
    }).finally(() => {
      refreshing = null;
    });
    return refreshing;
  };

  const authorized = (path: string, init: RequestInit, token: string) => {
    // Headers accepts every form a caller may pass (object, array, Headers); a spread would not.
    const headers = new Headers(init.headers);
    headers.set('authorization', `Bearer ${token}`);
    return send(path, { ...init, headers });
  };

  /** Sends an authenticated request and checks the response against `schema`. */
  async function request<S extends z.ZodType>(
    path: string,
    schema: S,
    init: RequestInit = {},
  ): Promise<z.output<S>> {
    if (accessToken === null && !(await refresh())) throw new NotLoggedInError();

    let response = await authorized(path, init, accessToken ?? '');
    if (response.status === 401) {
      // Expired access token: refresh once and try again. A second 401 is a real answer.
      if (!(await refresh())) throw new NotLoggedInError();
      response = await authorized(path, init, accessToken ?? '');
    }
    if (response.status === 401) throw new NotLoggedInError();
    if (!response.ok) throw await toApiError(response);

    // The API is ours, but a mismatch here means the two were deployed out of step: fail loudly.
    return schema.parse(await response.json());
  }

  async function login(email: string, password: string): Promise<void> {
    const response = await send('/v1/auth/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email, password }),
    });
    if (!response.ok) throw await toApiError(response);
    accessToken = loginResponseSchema.parse(await response.json()).accessToken;
  }

  async function logout(): Promise<void> {
    accessToken = null;
    // Under the lock, so it can't race a refresh in another tab that is rotating the same token.
    await lock('beacon-refresh', () => send('/v1/auth/logout', { method: 'POST' }));
  }

  /**
   * A token for a connection that can't use request(), like the live-update socket. `renew` gets a
   * new one even if this tab has one: the server just said it expired.
   */
  async function token({ renew = false } = {}): Promise<string> {
    if ((renew || accessToken === null) && !(await refresh())) throw new NotLoggedInError();
    if (accessToken === null) throw new NotLoggedInError();
    return accessToken;
  }

  return { request, login, logout, token };
}

export type ApiClient = ReturnType<typeof createApiClient>;
