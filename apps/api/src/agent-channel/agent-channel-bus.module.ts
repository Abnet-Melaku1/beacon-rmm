import { Module } from '@nestjs/common';
import { RedisModule } from '../redis/redis.module.js';
import { AgentChannelBus } from './agent-channel-bus.js';

/**
 * Static, so the commands module (which publishes) and the agent channel (which listens) share one
 * bus and one subscriber connection per process.
 */
@Module({
  imports: [RedisModule],
  providers: [AgentChannelBus],
  exports: [AgentChannelBus],
})
export class AgentChannelBusModule {}
