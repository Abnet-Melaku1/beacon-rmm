import { Module } from '@nestjs/common';
import { RedisModule } from '../redis/redis.module.js';
import { PresenceService } from './presence.service.js';

@Module({ imports: [RedisModule], providers: [PresenceService], exports: [PresenceService] })
export class PresenceModule {}
