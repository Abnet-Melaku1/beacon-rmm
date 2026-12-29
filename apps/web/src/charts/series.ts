export interface Sample {
  at: Date;
  /** Null when unknown (e.g. a disk size of 0): drawn as a gap, not as zero. */
  value: number | null;
}

export interface Point {
  at: Date;
  value: number;
}

/**
 * Splits samples into runs to draw as separate lines. A run ends at an unknown value or where
 * consecutive samples are more than `maxGapMs` apart: the device sent nothing then, and a line
 * across the gap would invent data.
 */
export function splitIntoRuns(samples: readonly Sample[], maxGapMs: number): Point[][] {
  const runs: Point[][] = [];
  let current: Point[] = [];
  let previous: number | undefined;
  for (const { at, value } of samples) {
    const time = at.getTime();
    const brokeOff = previous !== undefined && time - previous > maxGapMs;
    if (value === null || brokeOff) {
      if (current.length > 0) runs.push(current);
      current = [];
    }
    if (value !== null) current.push({ at, value });
    previous = time;
  }
  if (current.length > 0) runs.push(current);
  return runs;
}

/** Index of the time closest to `time` in an ascending list; -1 when the list is empty. */
export function nearestIndex(times: readonly number[], time: number): number {
  if (times.length === 0) return -1;
  let low = 0;
  let high = times.length - 1;
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    if ((times[middle] ?? 0) < time) low = middle + 1;
    else high = middle;
  }
  // `low` is the first time >= `time`; the one before it may be closer.
  const before = times[low - 1];
  const after = times[low] ?? 0;
  return before !== undefined && time - before <= after - time ? low - 1 : low;
}

/** Maps [d0, d1] onto [r0, r1] linearly. */
export function linearScale(
  [d0, d1]: readonly [number, number],
  [r0, r1]: readonly [number, number],
): (value: number) => number {
  const span = d1 - d0 || 1;
  return (value) => r0 + ((value - d0) / span) * (r1 - r0);
}

const DAY_MS = 86_400_000;

/** Short time-axis label: clock time within a day, the date for longer ranges. */
export function formatTick(at: Date, rangeMs: number): string {
  return rangeMs <= DAY_MS
    ? at.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' })
    : at.toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
}
