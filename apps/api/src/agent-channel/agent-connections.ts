import { Injectable } from '@nestjs/common';
import type { WebSocket } from 'ws';
import type { DeviceIdentity } from '../devices/devices.repository.js';

export interface AgentConnection {
  device: DeviceIdentity;
  socket: WebSocket;
}

/**
 * The agents connected to this API process, at most one socket per device. Only this process's:
 * with several API instances behind a load balancer, finding the instance that holds a device's
 * socket is the command router's job (slice 3.2).
 */
@Injectable()
export class AgentConnections {
  private readonly byDevice = new Map<string, AgentConnection>();
  private readonly bySocket = new Map<WebSocket, AgentConnection>();

  /** Registers the socket and returns the connection it replaces, which the caller closes. */
  register(device: DeviceIdentity, socket: WebSocket): AgentConnection | undefined {
    const previous = this.byDevice.get(device.id);
    if (previous !== undefined) this.bySocket.delete(previous.socket);
    const connection = { device, socket };
    this.byDevice.set(device.id, connection);
    this.bySocket.set(socket, connection);
    return previous;
  }

  /** Forgets the socket. Removes the device only if this socket still holds it. */
  unregister(socket: WebSocket): AgentConnection | undefined {
    const connection = this.bySocket.get(socket);
    if (connection === undefined) return undefined;
    this.bySocket.delete(socket);
    // A replaced socket closes after its successor registered: it must not remove the successor.
    if (this.byDevice.get(connection.device.id)?.socket === socket) {
      this.byDevice.delete(connection.device.id);
    }
    return connection;
  }

  /**
   * The device's connection, if it is connected here. Takes the tenant too: device ids are global,
   * so a caller holding another tenant's id must still find nothing.
   */
  get(tenantId: string, deviceId: string): AgentConnection | undefined {
    const connection = this.byDevice.get(deviceId);
    return connection?.device.tenantId === tenantId ? connection : undefined;
  }

  /** Every device connected here. */
  all(): IterableIterator<AgentConnection> {
    return this.byDevice.values();
  }
}
