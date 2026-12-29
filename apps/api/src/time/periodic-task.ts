import type { Logger } from '@nestjs/common';
import { setTimeout as sleep } from 'node:timers/promises';

/**
 * Runs `task` again and again with a fixed pause after each run, unlike setInterval, so a slow run
 * never overlaps the next one. A failed run is logged and the next one tries again. The first
 * run starts after one pause.
 */
export class PeriodicTask {
  private readonly stopping = new AbortController();
  private loop: Promise<void> | undefined;

  constructor(
    private readonly name: string,
    private readonly intervalMs: number,
    private readonly task: () => Promise<unknown>,
    private readonly logger: Logger,
  ) {}

  start(): void {
    this.loop ??= this.run();
  }

  /** Cancels the pause, and waits for a run in progress to finish. */
  async stop(): Promise<void> {
    this.stopping.abort();
    await this.loop;
  }

  private async run(): Promise<void> {
    while (await this.waitForNextRun()) {
      try {
        await this.task();
      } catch (error) {
        this.logger.error({ err: error, task: this.name }, 'Periodic task failed');
      }
    }
  }

  /** False once stop() was called. */
  private async waitForNextRun(): Promise<boolean> {
    return sleep(this.intervalMs, true, { signal: this.stopping.signal }).catch(() => false);
  }
}
