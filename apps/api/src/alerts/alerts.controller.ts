import {
  type AlertListQuery,
  alertListQuerySchema,
  type AlertListResponse,
  type AlertResponse,
} from '@beacon/shared';
import {
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Inject,
  Param,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { z } from 'zod';
import type { UserIdentity } from '../auth/access-token.service.js';
import { MinimumRole } from '../auth/roles.js';
import { CurrentUser, UserAuthGuard } from '../auth/user-auth.guard.js';
import { TenantEventPublisher } from '../events/tenant-events.js';
import { DomainError } from '../http/domain-error.js';
import { CLOCK, type Clock } from '../time/clock.js';
import { AlertsRepository } from './alerts.repository.js';

/** Until the list is paginated, one response returns at most this many alerts. */
export const ALERT_LIST_LIMIT = 500;

export class AlertNotFoundError extends DomainError {
  readonly kind = 'not_found';

  constructor() {
    super('No such alert');
  }
}

export class AlertAlreadyResolvedError extends DomainError {
  readonly kind = 'conflict';

  constructor() {
    super('The alert is already resolved');
  }
}

type StoredAlert = Awaited<ReturnType<AlertsRepository['list']>>[number];

const toResponse = (alert: StoredAlert): AlertResponse => ({
  ...alert,
  openedAt: alert.openedAt.toISOString(),
  acknowledgedAt: alert.acknowledgedAt?.toISOString() ?? null,
  resolvedAt: alert.resolvedAt?.toISOString() ?? null,
});

const alertIdSchema = z.uuid();

@Controller('v1/alerts')
@UseGuards(UserAuthGuard)
export class AlertsController {
  constructor(
    private readonly alerts: AlertsRepository,
    private readonly events: TenantEventPublisher,
    @Inject(CLOCK) private readonly clock: Clock,
  ) {}

  @Get()
  async list(
    @CurrentUser() user: UserIdentity,
    @Query({ schema: alertListQuerySchema }) query: AlertListQuery,
  ): Promise<AlertListResponse> {
    // One extra row tells whether there are more, without a separate count query.
    const rows = await this.alerts.list(user.tenantId, query.state, ALERT_LIST_LIMIT + 1);
    return {
      alerts: rows.slice(0, ALERT_LIST_LIMIT).map(toResponse),
      truncated: rows.length > ALERT_LIST_LIMIT,
    };
  }

  /** "I'm on it." Acknowledging again returns the alert as it is, so a retry is harmless. */
  @Post(':id/acknowledge')
  @HttpCode(HttpStatus.OK)
  @MinimumRole('technician')
  async acknowledge(
    @CurrentUser() user: UserIdentity,
    @Param('id', { schema: alertIdSchema }) alertId: string,
  ): Promise<AlertResponse> {
    const result = await this.alerts.acknowledge(
      user.tenantId,
      alertId,
      user.userId,
      this.clock.now(),
    );
    if (result.outcome === 'not_found') throw new AlertNotFoundError();
    if (result.outcome === 'already_resolved') throw new AlertAlreadyResolvedError();
    if (result.outcome === 'changed') await this.events.publish([user.tenantId], 'alerts.changed');
    return toResponse(result.alert);
  }

  /**
   * Closes the alert by hand. If the condition still holds, the worker opens a new alert at its
   * next check: acknowledge is the way to say "known, being worked on".
   */
  @Post(':id/resolve')
  @HttpCode(HttpStatus.OK)
  @MinimumRole('technician')
  async resolve(
    @CurrentUser() user: UserIdentity,
    @Param('id', { schema: alertIdSchema }) alertId: string,
  ): Promise<AlertResponse> {
    const result = await this.alerts.resolve(user.tenantId, alertId, user.userId, this.clock.now());
    if (result.outcome === 'not_found') throw new AlertNotFoundError();
    if (result.outcome === 'changed') await this.events.publish([user.tenantId], 'alerts.changed');
    return toResponse(result.alert);
  }
}
