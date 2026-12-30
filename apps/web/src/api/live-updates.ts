import {
  AUTHENTICATE_EVENT,
  EVENTS_CLOSE,
  type ServerMessage,
  serverMessageSchema,
} from '@beacon/shared';
import { NotLoggedInError } from './client.js';

/** `live`: events are arriving. `offline`: they aren't, so the dashboard polls instead. */
export type LiveStatus = 'connecting' | 'live' | 'offline';

export interface LiveSocket {
  send(text: string): void;
  close(code?: number): void;
}

export interface LiveSocketHandlers {
  open(): void;
  message(text: string): void;
  close(code: number): void;
}

export type OpenSocket = (url: string, handlers: LiveSocketHandlers) => LiveSocket;

export const openBrowserSocket: OpenSocket = (url, handlers) => {
  const socket = new WebSocket(url);
  socket.onopen = () => {
    handlers.open();
  };
  socket.onmessage = (event) => {
    if (typeof event.data === 'string') handlers.message(event.data);
  };
  // An error is always followed by close, which is where reconnecting happens.
  socket.onclose = (event) => {
    handlers.close(event.code);
  };
  return socket;
};

export interface LiveUpdatesOptions {
  url: string;
  token: (options: { renew: boolean }) => Promise<string>;
  onMessage: (message: ServerMessage) => void;
  onStatus: (status: LiveStatus) => void;
  /** The session is gone; no reconnecting until the user logs in again. */
  onLoggedOut: () => void;
  openSocket?: OpenSocket;
  random?: () => number;
}

const RETRY_BASE_MS = 1_000;
const RETRY_MAX_MS = 30_000;

/** Keeps a live-update socket open, reconnecting with backoff. Returns a function that stops it. */
export function startLiveUpdates({
  url,
  token,
  onMessage,
  onStatus,
  onLoggedOut,
  openSocket = openBrowserSocket,
  random = Math.random,
}: LiveUpdatesOptions): () => void {
  let socket: LiveSocket | undefined;
  let retryTimer: ReturnType<typeof setTimeout> | undefined;
  let failures = 0;
  let renewToken = false;
  let isStopped = false;

  const stop = () => {
    isStopped = true;
    clearTimeout(retryTimer);
    socket?.close(1000);
    socket = undefined;
  };

  const retryLater = () => {
    // Full jitter, like the agent (1.7): after a server restart, dashboards don't all return at once.
    const ceiling = Math.min(RETRY_MAX_MS, RETRY_BASE_MS * 2 ** failures);
    failures++;
    retryTimer = setTimeout(connect, random() * ceiling);
  };

  function connect(): void {
    if (isStopped) return;
    const current: LiveSocket = openSocket(url, {
      open: () => {
        void authenticate(current);
      },
      message: (text) => {
        if (socket !== current) return;
        const message = parse(text);
        if (message === undefined) return;
        if (message.type === 'ready') {
          failures = 0;
          onStatus('live');
        }
        onMessage(message);
      },
      close: (code) => {
        if (socket !== current) return;
        socket = undefined;
        onStatus('offline');
        if (code === EVENTS_CLOSE.unauthenticated) renewToken = true;
        retryLater();
      },
    });
    socket = current;
  }

  async function authenticate(current: LiveSocket): Promise<void> {
    let accessToken: string;
    try {
      accessToken = await token({ renew: renewToken });
      renewToken = false;
    } catch (error) {
      if (error instanceof NotLoggedInError) {
        stop();
        onLoggedOut();
      } else {
        // Refresh failed for another reason (network): close, which retries later.
        current.close();
      }
      return;
    }
    if (socket !== current) return;
    current.send(JSON.stringify({ event: AUTHENTICATE_EVENT, data: { token: accessToken } }));
  }

  onStatus('connecting');
  connect();
  return stop;
}

function parse(text: string): ServerMessage | undefined {
  try {
    const result = serverMessageSchema.safeParse(JSON.parse(text));
    return result.success ? result.data : undefined;
  } catch {
    return undefined;
  }
}
