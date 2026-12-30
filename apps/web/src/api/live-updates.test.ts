import { EVENTS_CLOSE, type ServerMessage } from '@beacon/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NotLoggedInError } from './client.js';
import {
  type LiveSocketHandlers,
  type LiveStatus,
  type OpenSocket,
  startLiveUpdates,
} from './live-updates.js';

interface FakeSocket {
  handlers: LiveSocketHandlers;
  sent: string[];
  closedWith: number | undefined;
}

/** Records every socket opened; tests play the server by calling the handlers. */
function fakeSockets() {
  const sockets: FakeSocket[] = [];
  const openSocket: OpenSocket = (_url, handlers) => {
    const socket: FakeSocket = { handlers, sent: [], closedWith: undefined };
    sockets.push(socket);
    return {
      send: (text) => socket.sent.push(text),
      close: (code) => {
        socket.closedWith = code;
      },
    };
  };
  return { sockets, openSocket };
}

describe('startLiveUpdates', () => {
  let statuses: LiveStatus[];
  let messages: ServerMessage[];
  let onLoggedOut: () => void;

  beforeEach(() => {
    vi.useFakeTimers();
    statuses = [];
    messages = [];
    onLoggedOut = vi.fn();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  const start = (
    openSocket: OpenSocket,
    token: (options: { renew: boolean }) => Promise<string> = () => Promise.resolve('token-1'),
  ) =>
    startLiveUpdates({
      url: 'ws://test/v1/events',
      token,
      openSocket,
      onStatus: (status) => statuses.push(status),
      onMessage: (message) => messages.push(message),
      onLoggedOut,
      // Always the full backoff ceiling, so delays are predictable.
      random: () => 1,
    });

  /** Lets the token promise settle. */
  const settle = () => vi.advanceTimersByTimeAsync(0);

  it('authenticates on open, goes live on ready, then passes events on', async () => {
    const { sockets, openSocket } = fakeSockets();
    start(openSocket);

    sockets[0]?.handlers.open();
    await settle();
    expect(sockets[0]?.sent).toEqual([
      JSON.stringify({ event: 'authenticate', data: { token: 'token-1' } }),
    ]);

    sockets[0]?.handlers.message('{"type":"ready"}');
    sockets[0]?.handlers.message('{"type":"devices.changed"}');
    sockets[0]?.handlers.message('not json');
    sockets[0]?.handlers.message('{"type":"unknown"}');

    expect(statuses).toEqual(['connecting', 'live']);
    expect(messages).toEqual([{ type: 'ready' }, { type: 'devices.changed' }]);
  });

  it('reconnects with a doubling delay, reset once the server says ready', async () => {
    const { sockets, openSocket } = fakeSockets();
    start(openSocket);

    sockets[0]?.handlers.close(1006);
    expect(statuses).toEqual(['connecting', 'offline']);
    await vi.advanceTimersByTimeAsync(999);
    expect(sockets).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(sockets).toHaveLength(2);

    sockets[1]?.handlers.close(1006);
    await vi.advanceTimersByTimeAsync(1_999);
    expect(sockets).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(sockets).toHaveLength(3);

    sockets[2]?.handlers.message('{"type":"ready"}');
    sockets[2]?.handlers.close(1006);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(sockets).toHaveLength(4);
  });

  it('asks for a new token after the server closed for an expired one', async () => {
    const { sockets, openSocket } = fakeSockets();
    const token = vi.fn<(options: { renew: boolean }) => Promise<string>>(() =>
      Promise.resolve('token'),
    );
    start(openSocket, token);

    sockets[0]?.handlers.open();
    await settle();
    sockets[0]?.handlers.close(EVENTS_CLOSE.unauthenticated);
    await vi.advanceTimersByTimeAsync(1_000);
    sockets[1]?.handlers.open();
    await settle();
    sockets[1]?.handlers.close(1006);
    await vi.advanceTimersByTimeAsync(2_000);
    sockets[2]?.handlers.open();
    await settle();

    expect(token.mock.calls.map(([options]) => options.renew)).toEqual([false, true, false]);
  });

  it('stops for good when the session is gone', async () => {
    const { sockets, openSocket } = fakeSockets();
    start(openSocket, () => Promise.reject(new NotLoggedInError()));

    sockets[0]?.handlers.open();
    await settle();

    expect(onLoggedOut).toHaveBeenCalledOnce();
    expect(sockets[0]?.closedWith).toBe(1000);
    sockets[0]?.handlers.close(1000);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(sockets).toHaveLength(1);
  });

  it('closes the socket and never reconnects once stopped', async () => {
    const { sockets, openSocket } = fakeSockets();
    const stop = start(openSocket);
    sockets[0]?.handlers.close(1006);

    stop();
    await vi.advanceTimersByTimeAsync(60_000);

    expect(sockets).toHaveLength(1);
  });

  it('does not send a token on a socket that closed while the token was loading', async () => {
    const { sockets, openSocket } = fakeSockets();
    let release: (token: string) => void = () => undefined;
    start(openSocket, () => new Promise((resolve) => (release = resolve)));

    sockets[0]?.handlers.open();
    sockets[0]?.handlers.close(1006);
    release('late-token');
    await settle();

    expect(sockets[0]?.sent).toEqual([]);
  });
});
