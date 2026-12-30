import { describe, expect, it } from 'vitest';
import { msUntilOffline, OFFLINE_AFTER_MS, toPresence } from './presence.js';

const NOW = new Date('2026-01-01T12:00:00.000Z');
const msAgo = (ms: number) => NOW.getTime() - ms;

describe('toPresence', () => {
  it.each([
    ['just now', 0, true],
    ['exactly at the limit', OFFLINE_AFTER_MS, true],
    ['1 ms past the limit', OFFLINE_AFTER_MS + 1, false],
    ['an hour ago', 3_600_000, false],
  ])('treats a device last seen %s as online: %s', (_case, ago, isOnline) => {
    expect(toPresence(msAgo(ago), NOW).isOnline).toBe(isOnline);
  });

  it('reports a device that never sent a heartbeat as offline, without a time', () => {
    expect(toPresence(null, NOW)).toEqual({ isOnline: false, lastSeenAt: null });
  });

  it('keeps the exact last-seen time', () => {
    expect(toPresence(msAgo(5_000), NOW).lastSeenAt).toEqual(new Date('2026-01-01T11:59:55.000Z'));
  });
});

describe('msUntilOffline', () => {
  it('is the moment toPresence first says offline', () => {
    const lastSeen = msAgo(10_000);
    const wait = msUntilOffline(lastSeen, NOW);

    expect(wait).toBe(OFFLINE_AFTER_MS - 10_000 + 1);
    expect(toPresence(lastSeen, new Date(NOW.getTime() + wait - 1)).isOnline).toBe(true);
    expect(toPresence(lastSeen, new Date(NOW.getTime() + wait)).isOnline).toBe(false);
  });

  it('is 0 for a device that is already offline', () => {
    expect(msUntilOffline(msAgo(OFFLINE_AFTER_MS * 2), NOW)).toBe(0);
  });
});
