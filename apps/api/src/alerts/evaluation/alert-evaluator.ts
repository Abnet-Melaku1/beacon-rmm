import {
  type BeforeApplicationShutdown,
  Inject,
  Injectable,
  Logger,
  type OnApplicationBootstrap,
} from '@nestjs/common';
import { setTimeout as sleep } from 'node:timers/promises';
import { CLOCK, type Clock } from '../../time/clock.js';
import {
  ALERT_EVALUATION_OPTIONS,
  type AlertEvaluationOptions,
} from './alert-evaluation.options.js';
import { AlertEvaluationRepository, type OpenedAlert } from './alert-evaluation.repository.js';

/**
 * Checks the rules on a timer, not on every heartbeat: the database already holds the newest
 * metrics, a changed rule applies at the next tick, and two workers running it at once can't open
 * the same alert twice (see the alerts unique index).
 */
@Injectable()
export class AlertEvaluator implements OnApplicationBootstrap, BeforeApplicationShutdown {
  private readonly logger = new Logger(AlertEvaluator.name);
  private readonly stopping = new AbortController();
  private loop: Promise<void> | undefined;

  constructor(
    private readonly alerts: AlertEvaluationRepository,
    @Inject(CLOCK) private readonly clock: Clock,
    @Inject(ALERT_EVALUATION_OPTIONS) private readonly options: AlertEvaluationOptions,
  ) {}

  onApplicationBootstrap(): void {
    this.loop = this.run();
  }

  // Lets an evaluation in progress finish before the database pool closes.
  async beforeApplicationShutdown(): Promise<void> {
    this.stopping.abort();
    await this.loop;
  }

  async evaluate(): Promise<OpenedAlert[]> {
    const now = this.clock.now();
    const freshSince = new Date(now.getTime() - this.options.maxMetricAgeMs);
    const opened = await this.alerts.openDiskAlerts(now, freshSince);
    for (const alert of opened) {
      this.logger.log({ ...alert, kind: 'disk_usage' }, 'Alert opened');
    }
    return opened;
  }

  private async run(): Promise<void> {
    // A fixed pause after each run, so a slow evaluation never overlaps the next one.
    while (await this.waitForNextTick()) {
      try {
        await this.evaluate();
      } catch (error) {
        // The next tick tries again; nothing is lost, because the state lives in the database.
        this.logger.error({ err: error }, 'Alert evaluation failed');
      }
    }
  }

  /** False once shutdown has started. */
  private async waitForNextTick(): Promise<boolean> {
    return sleep(this.options.intervalMs, true, { signal: this.stopping.signal }).catch(
      () => false,
    );
  }
}
