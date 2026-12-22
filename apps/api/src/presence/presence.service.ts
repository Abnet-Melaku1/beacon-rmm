import { Inject, Injectable } from '@nestjs/common';
import { RedisService } from '../redis/redis.service.js';
import { CLOCK, type Clock } from '../time/clock.js';
import { type DevicePresence, presenceKey, toPresence } from './presence.js';

@Injectable()
export class PresenceService {
  constructor(
    private readonly redis: RedisService,
    @Inject(CLOCK) private readonly clock: Clock,
  ) {}

  /** Status of each given device. A device of another tenant is reported as never seen. */
  async getPresence(tenantId: string, deviceIds: string[]): Promise<Map<string, DevicePresence>> {
    if (deviceIds.length === 0) return new Map();
    const lastSeen = await this.redis.scoresOf(presenceKey(tenantId), deviceIds);
    const now = this.clock.now();
    return new Map(deviceIds.map((id, index) => [id, toPresence(lastSeen[index] ?? null, now)]));
  }
}
