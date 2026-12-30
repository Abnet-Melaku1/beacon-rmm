import { Module } from '@nestjs/common';
import { RedisModule } from '../redis/redis.module.js';
import { TenantEventPublisher } from './tenant-events.js';

@Module({
  imports: [RedisModule],
  providers: [TenantEventPublisher],
  exports: [TenantEventPublisher],
})
export class EventsModule {}
