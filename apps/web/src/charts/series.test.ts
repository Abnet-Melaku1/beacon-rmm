import { describe, expect, it } from 'vitest';
import { linearScale, nearestIndex, splitIntoRuns } from './series.js';

const at = (minute: number) => new Date(Date.UTC(2026, 5, 1, 12, minute));

describe('splitIntoRuns', () => {
  it('keeps samples one bucket apart in one run', () => {
    const runs = splitIntoRuns(
      [
        { at: at(0), value: 1 },
        { at: at(1), value: 2 },
      ],
      60_000,
    );

    expect(runs.map((run) => run.map((point) => point.value))).toEqual([[1, 2]]);
  });

  it('starts a new run after a silent gap or an unknown value', () => {
    const runs = splitIntoRuns(
      [
        { at: at(0), value: 1 },
        { at: at(5), value: 2 },
        { at: at(6), value: null },
        { at: at(7), value: 3 },
      ],
      60_000,
    );

    expect(runs.map((run) => run.map((point) => point.value))).toEqual([[1], [2], [3]]);
  });

  it('returns no runs for no samples', () => {
    expect(splitIntoRuns([], 60_000)).toEqual([]);
  });
});

describe('nearestIndex', () => {
  const times = [10, 20, 30];

  it.each([
    [0, 0],
    [14, 0],
    [15, 0],
    [16, 1],
    [29, 2],
    [99, 2],
  ])('finds the closest to %d at index %d', (time, index) => {
    expect(nearestIndex(times, time)).toBe(index);
  });

  it('returns -1 for an empty list', () => {
    expect(nearestIndex([], 5)).toBe(-1);
  });
});

describe('linearScale', () => {
  it('maps the domain onto the range, also inverted', () => {
    const y = linearScale([0, 100], [200, 0]);

    expect([y(0), y(50), y(100)]).toEqual([200, 100, 0]);
  });
});
