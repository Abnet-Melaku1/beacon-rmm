import type { WebSocket } from 'ws';

/**
 * Finds dead sockets: a sleeping laptop or a dropped network sends no close frame, so without
 * pings the server would keep the socket, and everything tied to it, forever. Every interval each
 * socket is pinged; one that hasn't answered the previous ping is terminated. Pings also keep
 * proxies and load balancers from closing idle connections.
 */
export class SocketLiveness {
  private readonly alive = new Map<WebSocket, boolean>();
  private timer: NodeJS.Timeout | undefined;

  constructor(private readonly intervalMs: number) {}

  start(): void {
    this.timer = setInterval(() => {
      this.pingAll();
    }, this.intervalMs);
  }

  stop(): void {
    clearInterval(this.timer);
  }

  track(socket: WebSocket): void {
    this.alive.set(socket, true);
    socket.on('pong', () => {
      if (this.alive.has(socket)) this.alive.set(socket, true);
    });
  }

  untrack(socket: WebSocket): void {
    this.alive.delete(socket);
  }

  private pingAll(): void {
    for (const [socket, isAlive] of this.alive) {
      if (!isAlive) {
        // No close handshake: it would wait for a peer that is gone.
        socket.terminate();
        continue;
      }
      this.alive.set(socket, false);
      socket.ping();
    }
  }
}
