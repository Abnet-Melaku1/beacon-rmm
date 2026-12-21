import { Module } from '@nestjs/common';
import { DevicesModule } from '../devices/devices.module.js';
import { RedisModule } from '../redis/redis.module.js';
import { HeartbeatQueue } from './heartbeat.queue.js';
import { HeartbeatsController } from './heartbeats.controller.js';

@Module({
  imports: [DevicesModule, RedisModule],
  controllers: [HeartbeatsController],
  providers: [HeartbeatQueue],
})
export class HeartbeatsModule {}
