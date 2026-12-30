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
import { TenantEventPublisher } from '../../events/tenant-events.js';
import { CLOCK, type Clock } from '../../time/clock.js';
import { PeriodicTask } from '../../time/periodic-task.js';
import {
  ALERT_EVALUATION_OPTIONS,
  type AlertEvaluationOptions,
} from './alert-evaluation.options.js';
import {
  AlertEvaluationRepository,
  type EvaluationResult,
  type OfflineRule,
  type ResolvedAlert,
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
    private readonly events: TenantEventPublisher,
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

  async sweep(): Promise<EvaluationResult> {
    const now = this.clock.now();
    const result: EvaluationResult = {
      opened: [],
      resolved: await this.alerts.resolveAlertsOfDisabledRules('device_offline', now),
    };
    for (const rule of await this.alerts.enabledOfflineRules()) {
      // One tenant failing (e.g. a timeout) must not stop the others from being checked.
      try {
        const tenant = await this.sweepTenant(rule, now);
        result.opened.push(...tenant.opened);
        result.resolved.push(...tenant.resolved);
      } catch (error) {
        this.logger.error({ err: error, tenantId: rule.tenantId }, 'Offline sweep failed');
      }
    }
    for (const alert of result.resolved) {
      this.logger.log({ ...alert, kind: 'device_offline' }, 'Alert resolved');
    }
    for (const alert of result.opened) {
      this.logger.log({ ...alert, kind: 'device_offline' }, 'Alert opened');
    }
    await this.events.publish(
      [...result.resolved, ...result.opened].map((alert) => alert.tenantId),
      'alerts.changed',
    );
    return result;
  }

  private async sweepTenant(rule: OfflineRule, now: Date): Promise<EvaluationResult> {
    const key = presenceKey(rule.tenantId);
    // Silent for more than the threshold = last seen strictly before this moment.
    const cutoffMs = now.getTime() - rule.thresholdSeconds * 1000;

    // Resolve first: a device that is back must not count as silent in this same sweep.
    const resolved = await this.resolveDevicesBack(rule, key, cutoffMs, now);

    const silent: SilentDevice[] = [];
    for (const { value, score } of await this.redis.membersScoredBelow(key, cutoffMs)) {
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
    return { opened, resolved };
  }

  /** Resolves the rule's active alerts whose device was seen at or after the cutoff. */
  private async resolveDevicesBack(
    rule: OfflineRule,
    key: string,
    cutoffMs: number,
    now: Date,
  ): Promise<ResolvedAlert[]> {
    const active = await this.alerts.activeAlerts(rule.tenantId, rule.id);
    if (active.length === 0) return [];
    const lastSeen = await this.redis.scoresOf(
      key,
      active.map((alert) => alert.deviceId),
    );
    const back = active.filter((_alert, index) => {
      const score = lastSeen[index];
      return score != null && score >= cutoffMs;
    });
    return this.alerts.resolve(
      rule.tenantId,
      back.map((alert) => alert.id),
      now,
    );
  }
}
