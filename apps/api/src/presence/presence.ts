/** Three missed heartbeats (one every 10 s), so one slow request doesn't flip a device offline. */
export const OFFLINE_AFTER_MS = 30_000;

/**
 * One sorted set per tenant: member = device id, score = last heartbeat time in ms (server clock).
 * Per tenant, so reading one tenant's devices never touches another's.
 */
export function presenceKey(tenantId: string): string {
  return `presence:${tenantId}`;
}

export interface DevicePresence {
  isOnline: boolean;
  /** Null when the device has never sent a heartbeat (or Redis lost the data). */
  lastSeenAt: Date | null;
}

/** How long until a device last seen at `lastSeenMs` counts as offline; 0 if it already does. */
export function msUntilOffline(lastSeenMs: number, now: Date): number {
  // +1: a device exactly OFFLINE_AFTER_MS silent is still online (see toPresence).
  return Math.max(0, lastSeenMs + OFFLINE_AFTER_MS - now.getTime() + 1);
}

export function toPresence(lastSeenMs: number | null, now: Date): DevicePresence {
  if (lastSeenMs === null) return { isOnline: false, lastSeenAt: null };
  return {
    isOnline: now.getTime() - lastSeenMs <= OFFLINE_AFTER_MS,
    lastSeenAt: new Date(lastSeenMs),
  };
}
