import { EventEmitter } from 'node:events';
import { describe, expect, it } from 'vitest';
import type { WebSocket } from 'ws';
import { AgentConnections } from './agent-connections.js';

// The registry only compares sockets by identity, so any distinct object will do.
const socket = () => new EventEmitter() as unknown as WebSocket;
const device = { id: 'device-1', tenantId: 'tenant-1' };

describe('AgentConnections', () => {
  it('finds a registered device, for its own tenant only', () => {
    const connections = new AgentConnections();
    const first = socket();
    connections.register(device, first);

    expect(connections.get('tenant-1', 'device-1')?.socket).toBe(first);
    expect(connections.get('tenant-2', 'device-1')).toBeUndefined();
  });

  it('returns the connection a newer one replaces', () => {
    const connections = new AgentConnections();
    const first = socket();
    const second = socket();

    expect(connections.register(device, first)).toBeUndefined();
    expect(connections.register(device, second)?.socket).toBe(first);
    expect(connections.get('tenant-1', 'device-1')?.socket).toBe(second);
  });

  it('keeps the newer connection when the replaced one closes afterwards', () => {
    const connections = new AgentConnections();
    const first = socket();
    const second = socket();
    connections.register(device, first);
    connections.register(device, second);

    expect(connections.unregister(first)).toBeUndefined();
    expect(connections.get('tenant-1', 'device-1')?.socket).toBe(second);
  });

  it('forgets the device when its socket closes', () => {
    const connections = new AgentConnections();
    const only = socket();
    connections.register(device, only);

    expect(connections.unregister(only)?.device).toEqual(device);
    expect(connections.get('tenant-1', 'device-1')).toBeUndefined();
    expect(connections.unregister(only)).toBeUndefined();
  });
});
