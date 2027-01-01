/**
 * The command channel between the server and each agent. The agent dials out (the server never
 * connects into a customer's network) and authenticates with its device credential in the
 * `Authorization: Bearer` header of the upgrade request. Unlike a browser, the agent can set
 * headers, so the credential never travels in the URL.
 *
 * The Go agent implements the other side; keep agent/internal/channel in step with this file.
 */
export const AGENT_CHANNEL_PATH = '/v1/agent/channel';

/**
 * What the server sends. `ready`: the connection is registered. `command`: a signed command;
 * `payload` is the exact signed JSON string (see CommandSigner), to verify before parsing it.
 */
export type AgentServerMessage =
  { type: 'ready' } | { type: 'command'; payload: string; signature: string; keyId: string };

/** Close codes 4000-4999 are free for applications (RFC 6455 §7.4.2). */
export const AGENT_CLOSE = {
  /** Missing or invalid credential. Retrying with the same one won't help. */
  unauthenticated: 4401,
  /**
   * A newer connection for the same device took over. Normal after a network blip; when it keeps
   * happening, two machines share one credential (e.g. a cloned VM).
   */
  replaced: 4409,
  /** The server can't check credentials right now (e.g. the database is down): retry later. */
  unavailable: 4503,
} as const;
