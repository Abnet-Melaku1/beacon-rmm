import type { Logger } from '@nestjs/common';
import { describe, expect, it, vi } from 'vitest';
import { PeriodicTask } from './periodic-task.js';

const silentLogger = (): Logger => ({ error: vi.fn() }) as unknown as Logger;

describe('PeriodicTask', () => {
  it('keeps running after a failed run, and logs the failure', async () => {
    const error = vi.fn();
    const logger = { error } as unknown as Logger;
    let runs = 0;
    const task = new PeriodicTask(
      'test',
      1,
      () => {
        runs++;
        return runs === 1 ? Promise.reject(new Error('boom')) : Promise.resolve();
      },
      logger,
    );

    task.start();
    await vi.waitFor(() => {
      expect(runs).toBeGreaterThanOrEqual(3);
    });
    await task.stop();

    expect(error).toHaveBeenCalledTimes(1);
  });

  it('never starts a run while the previous one is still going', async () => {
    let running = 0;
    let maxRunning = 0;
    let runs = 0;
    const task = new PeriodicTask(
      'test',
      1,
      async () => {
        running++;
        maxRunning = Math.max(maxRunning, running);
        await new Promise((resolve) => setTimeout(resolve, 10));
        running--;
        runs++;
      },
      silentLogger(),
    );

    task.start();
    await vi.waitFor(() => {
      expect(runs).toBeGreaterThanOrEqual(3);
    });
    await task.stop();

    expect(maxRunning).toBe(1);
  });

  it('waits for the run in progress when stopped, then runs no more', async () => {
    let started = 0;
    let finishRun = () => {};
    const task = new PeriodicTask(
      'test',
      1,
      () => {
        started++;
        return new Promise<void>((resolve) => {
          finishRun = resolve;
        });
      },
      silentLogger(),
    );

    task.start();
    await vi.waitFor(() => {
      expect(started).toBe(1);
    });
    let stopped = false;
    const stopping = task.stop().then(() => {
      stopped = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(stopped).toBe(false);

    finishRun();
    await stopping;
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(started).toBe(1);
  });
});
