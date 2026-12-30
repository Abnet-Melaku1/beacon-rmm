import type { DeviceListResponse } from '@beacon/shared';
import { Controller, Get, Inject, UseGuards } from '@nestjs/common';
import type { UserIdentity } from '../auth/access-token.service.js';
import { CurrentUser, UserAuthGuard } from '../auth/user-auth.guard.js';
import { DomainError } from '../http/domain-error.js';
import { msUntilOffline } from '../presence/presence.js';
import { PresenceService } from '../presence/presence.service.js';
import { CLOCK, type Clock } from '../time/clock.js';
import { DeviceListRepository } from './device-list.repository.js';

/** Until the list is paginated, one response returns at most this many devices. */
export const DEVICE_LIST_LIMIT = 1000;

export class PresenceUnavailableError extends DomainError {
  readonly kind = 'unavailable';

  constructor(cause: unknown) {
    super('Device status is unavailable right now; try again shortly', { cause });
  }
}

@Controller('v1/devices')
@UseGuards(UserAuthGuard)
export class DevicesController {
  constructor(
    private readonly deviceList: DeviceListRepository,
    private readonly presence: PresenceService,
    @Inject(CLOCK) private readonly clock: Clock,
  ) {}

  @Get()
  async list(@CurrentUser() user: UserIdentity): Promise<DeviceListResponse> {
    // One extra row tells whether there are more, without a separate count query.
    const rows = await this.deviceList.list(user.tenantId, DEVICE_LIST_LIMIT + 1);
    const page = rows.slice(0, DEVICE_LIST_LIMIT);

    // Without Redis we can't tell online from offline; showing everything offline would be a lie.
    const presence = await this.presence
      .getPresence(
        user.tenantId,
        page.map((row) => row.id),
      )
      .catch((error: unknown) => {
        throw new PresenceUnavailableError(error);
      });

    const now = this.clock.now();
    const untilOffline = [...presence.values()]
      .filter((status) => status.isOnline && status.lastSeenAt !== null)
      .map((status) => msUntilOffline(status.lastSeenAt?.getTime() ?? 0, now));

    return {
      truncated: rows.length > DEVICE_LIST_LIMIT,
      statusChangesInMs: untilOffline.length > 0 ? Math.min(...untilOffline) : null,
      devices: page.map(({ latest, enrolledAt, ...device }) => {
        const status = presence.get(device.id);
        return {
          ...device,
          enrolledAt: enrolledAt.toISOString(),
          isOnline: status?.isOnline ?? false,
          lastSeenAt: status?.lastSeenAt?.toISOString() ?? null,
          latestMetrics: latest && { ...latest, receivedAt: latest.receivedAt.toISOString() },
        };
      }),
    };
  }
}
