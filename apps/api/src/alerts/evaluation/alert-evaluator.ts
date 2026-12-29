import {
  type BeforeApplicationShutdown,
  Inject,
  Injectable,
  Logger,
  type OnApplicationBootstrap,
} from '@nestjs/common';
import { CLOCK, type Clock } from '../../time/clock.js';
import { PeriodicTask } from '../../time/periodic-task.js';
import {
  ALERT_EVALUATION_OPTIONS,
  type AlertEvaluationOptions,
} from './alert-evaluation.options.js';
import { AlertEvaluationRepository, type OpenedAlert } from './alert-evaluation.repository.js';

/**
 * Checks the disk rules on a timer, not on every heartbeat: the database already holds the newest
 * metrics, a changed rule applies at the next tick, and two workers running it at once can't open
 * the same alert twice (see the alerts unique index).
 */
@Injectable()
export class AlertEvaluator implements OnApplicationBootstrap, BeforeApplicationShutdown {
  private readonly logger = new Logger(AlertEvaluator.name);
  private readonly timer: PeriodicTask;

  constructor(
    private readonly alerts: AlertEvaluationRepository,
    @Inject(CLOCK) private readonly clock: Clock,
    @Inject(ALERT_EVALUATION_OPTIONS) private readonly options: AlertEvaluationOptions,
  ) {
    this.timer = new PeriodicTask(
      'disk alerts',
      options.diskIntervalMs,
      () => this.evaluate(),
      this.logger,
    );
  }

  onApplicationBootstrap(): void {
    this.timer.start();
  }

  // Lets an evaluation in progress finish before the database pool closes.
  async beforeApplicationShutdown(): Promise<void> {
    await this.timer.stop();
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
}
