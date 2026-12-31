import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { WebSocket } from 'ws';
import { SocketLiveness } from './socket-liveness.js';

class FakeSocket extends EventEmitter {
  ping = vi.fn();
  terminate = vi.fn();
  pong() {
    this.emit('pong');
  }
}

describe('SocketLiveness', () => {
  let liveness: SocketLiveness;

  beforeEach(() => {
    vi.useFakeTimers();
    liveness = new SocketLiveness(1_000);
    liveness.start();
  });

  afterEach(() => {
    liveness.stop();
    vi.useRealTimers();
  });

  const tracked = () => {
    const socket = new FakeSocket();
    liveness.track(socket as unknown as WebSocket);
    return socket;
  };

  it('keeps a socket that answers every ping', () => {
    const socket = tracked();
    for (let i = 0; i < 3; i++) {
      vi.advanceTimersByTime(1_000);
      socket.pong();
    }

    expect(socket.ping).toHaveBeenCalledTimes(3);
    expect(socket.terminate).not.toHaveBeenCalled();
  });

  it('terminates a socket that missed a ping', () => {
    const socket = tracked();
    vi.advanceTimersByTime(1_000);
    expect(socket.terminate).not.toHaveBeenCalled();

    vi.advanceTimersByTime(1_000);
    expect(socket.terminate).toHaveBeenCalledOnce();
  });

  it('forgets an untracked socket, even if it answers later', () => {
    const socket = tracked();
    liveness.untrack(socket as unknown as WebSocket);
    socket.pong();
    vi.advanceTimersByTime(5_000);

    expect(socket.ping).not.toHaveBeenCalled();
    expect(socket.terminate).not.toHaveBeenCalled();
  });
});
