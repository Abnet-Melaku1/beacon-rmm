import {
  type BeforeApplicationShutdown,
  Inject,
  Injectable,
  Logger,
  type OnApplicationBootstrap,
} from '@nestjs/common';
import { z } from 'zod';
import { presenceKey } from '../../presence/presence.js';
import { RedisService } from '../../redis/redis.service.js';
import { CLOCK, type Clock } from '../../time/clock.js';
import { PeriodicTask } from '../../time/periodic-task.js';
import {
  ALERT_EVALUATION_OPTIONS,
  type AlertEvaluationOptions,
} from './alert-evaluation.options.js';
import {
  AlertEvaluationRepository,
  type OfflineRule,
  type OpenedAlert,
  type SilentDevice,
} from './alert-evaluation.repository.js';

const deviceIdSchema = z.uuid();

/**
 * Finds devices that went silent by reading the presence sorted sets: one range query per tenant
 * with an offline rule returns exactly the devices last seen before the threshold. Pull-based on
 * a timer, so a worker that was down catches up at its next sweep (see ADR-0006).
 */
@Injectable()
export class OfflineSweep implements OnApplicationBootstrap, BeforeApplicationShutdown {
  private readonly logger = new Logger(OfflineSweep.name);
  private readonly timer: PeriodicTask;

  constructor(
    private readonly alerts: AlertEvaluationRepository,
    private readonly redis: RedisService,
    @Inject(CLOCK) private readonly clock: Clock,
    @Inject(ALERT_EVALUATION_OPTIONS) options: AlertEvaluationOptions,
  ) {
    this.timer = new PeriodicTask(
      'offline sweep',
      options.offlineIntervalMs,
      () => this.sweep(),
      this.logger,
    );
  }

  onApplicationBootstrap(): void {
    this.timer.start();
  }

  async beforeApplicationShutdown(): Promise<void> {
    await this.timer.stop();
  }

  async sweep(): Promise<OpenedAlert[]> {
    const now = this.clock.now();
    const opened: OpenedAlert[] = [];
    for (const rule of await this.alerts.enabledOfflineRules()) {
      // One tenant failing (e.g. a timeout) must not stop the others from being checked.
      try {
        opened.push(...(await this.sweepTenant(rule, now)));
      } catch (error) {
        this.logger.error({ err: error, tenantId: rule.tenantId }, 'Offline sweep failed');
      }
    }
    return opened;
  }

  private async sweepTenant(rule: OfflineRule, now: Date): Promise<OpenedAlert[]> {
    // Silent for more than the threshold = last seen strictly before this moment.
    const cutoffMs = now.getTime() - rule.thresholdSeconds * 1000;
    const members = await this.redis.membersScoredBelow(presenceKey(rule.tenantId), cutoffMs);

    const silent: SilentDevice[] = [];
    for (const { value, score } of members) {
      // Only the ingestion path writes these, but a bad member must not fail the whole tenant.
      if (!deviceIdSchema.safeParse(value).success) {
        this.logger.warn(
          { tenantId: rule.tenantId },
          'Ignoring a presence entry that is not a device id',
        );
        continue;
      }
      silent.push({ deviceId: value, secondsSilent: (now.getTime() - score) / 1000 });
    }

    const opened = await this.alerts.openOfflineAlerts(rule.tenantId, rule.id, silent, now);
    for (const alert of opened) {
      this.logger.log({ ...alert, kind: 'device_offline' }, 'Alert opened');
    }
    return opened;
  }
}
