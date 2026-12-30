export interface LiveUpdatesOptions {
  /** A socket that hasn't authenticated by then is closed, so idle sockets can't pile up. */
  authTimeoutMs: number;
  /** At most one message per tenant this often: 1,000 devices send 100 heartbeats a second. */
  coalesceMs: number;
  /** Pings find dead connections (sleeping laptop, dropped Wi-Fi) and keep proxies from timing out. */
  pingIntervalMs: number;
}

export const LIVE_UPDATES_OPTIONS = Symbol('LIVE_UPDATES_OPTIONS');

export const defaultLiveUpdatesOptions = (): LiveUpdatesOptions => ({
  authTimeoutMs: 5_000,
  coalesceMs: 1_000,
  pingIntervalMs: 30_000,
});
