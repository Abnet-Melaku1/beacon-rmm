import { Injectable, Logger } from '@nestjs/common';
import { DatabaseService } from '../database/database.service.js';
import { RedisService } from '../redis/redis.service.js';

type CheckStatus = 'up' | 'down';

export interface ReadinessReport {
  status: 'ready' | 'not_ready';
  checks: { postgres: CheckStatus; redis: CheckStatus };
}

@Injectable()
export class HealthService {
  private readonly logger = new Logger(HealthService.name);

  constructor(
    private readonly database: DatabaseService,
    private readonly redis: RedisService,
  ) {}

  async checkReadiness(): Promise<ReadinessReport> {
    const [postgres, redis] = await Promise.all([
      this.check('postgres', this.database.ping()),
      this.check('redis', this.redis.ping()),
    ]);
    const isReady = postgres === 'up' && redis === 'up';
    return { status: isReady ? 'ready' : 'not_ready', checks: { postgres, redis } };
  }

  // The reason goes to the logs only: the endpoint is public and must not leak internals.
  private async check(dependency: string, ping: Promise<void>): Promise<CheckStatus> {
    try {
      await ping;
      return 'up';
    } catch (error) {
      this.logger.warn({ err: error, dependency }, 'Readiness check failed');
      return 'down';
    }
  }
}
