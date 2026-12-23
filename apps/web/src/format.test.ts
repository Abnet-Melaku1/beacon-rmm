import { describe, expect, it } from 'vitest';
import { formatAgo, formatBytes, percentOf } from './format.js';

describe('formatBytes', () => {
  it.each([
    [0, '0 B'],
    [1023, '1023 B'],
    [1536, '1.5 KB'],
    [8 * 1024 ** 3, '8.0 GB'],
    [512 * 1024 ** 3, '512 GB'],
    [3 * 1024 ** 6, '3072 PB'],
  ])('%i bytes → %s', (bytes, expected) => {
    expect(formatBytes(bytes)).toBe(expected);
  });
});

describe('percentOf', () => {
  it('rounds to a whole percent', () => {
    expect(percentOf(1, 3)).toBe(33);
  });

  it('is 0 for an unknown total instead of NaN', () => {
    expect(percentOf(5, 0)).toBe(0);
  });
});

describe('formatAgo', () => {
  const now = new Date('2026-06-01T12:00:00Z');
  const ago = (seconds: number) => new Date(now.getTime() - seconds * 1000);

  it.each([
    [2, 'just now'],
    [42, '42 s ago'],
    [5 * 60 + 30, '5 min ago'],
    [3 * 3600, '3 h ago'],
    [2 * 86_400, '2 d ago'],
    // A clock a little ahead must not show "-3 s ago".
    [-3, 'just now'],
  ])('%i s → %s', (seconds, expected) => {
    expect(formatAgo(ago(seconds), now)).toBe(expected);
  });
});
