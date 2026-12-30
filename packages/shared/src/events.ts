import { z } from 'zod';

/**
 * Live updates are hints, not data: "devices changed" tells the dashboard to refetch the device
 * list, which stays the only source of truth. A lost hint costs a little freshness, never
 * correctness, and the same event can be sent twice without harm.
 */
export const TENANT_EVENT_TYPES = ['devices.changed', 'alerts.changed'] as const;
export type TenantEventType = (typeof TENANT_EVENT_TYPES)[number];

export const tenantEventSchema = z.object({ type: z.enum(TENANT_EVENT_TYPES) });
export type TenantEvent = z.infer<typeof tenantEventSchema>;

/** The dashboard's live-update socket. */
export const EVENTS_PATH = '/v1/events';

/**
 * The first message on a new socket: `{ "event": "authenticate", "data": { "token": "..." } }`.
 * In a message, not the URL: browsers can't set headers on a WebSocket, and URLs end up in logs.
 */
export const AUTHENTICATE_EVENT = 'authenticate';
export const authenticateDataSchema = z.object({ token: z.string().min(1).max(4096) });
export type AuthenticateData = z.infer<typeof authenticateDataSchema>;

/**
 * What the server sends. `ready` comes once the server is subscribed to the tenant's events: data
 * loaded after it can't miss a change, so that's when the dashboard refetches everything.
 */
export const serverMessageSchema = z.object({ type: z.enum(['ready', ...TENANT_EVENT_TYPES]) });
export type ServerMessage = z.infer<typeof serverMessageSchema>;

/** Close codes 4000-4999 are free for applications (RFC 6455 §7.4.2). */
export const EVENTS_CLOSE = {
  /** No valid authenticate message in time, or the token expired: refresh it and reconnect. */
  unauthenticated: 4401,
  /** The server can't deliver events right now (e.g. Redis is down): reconnect later. */
  unavailable: 4503,
} as const;
