import { type DynamicModule, Module } from '@nestjs/common';
import { AlertsModule } from './alerts/alerts.module.js';
import { ConfigModule } from './config/config.module.js';
import type { Env } from './config/env.js';
import { DevicesModule } from './devices/devices.module.js';
import { HealthModule } from './health/health.module.js';
import { HeartbeatsModule } from './heartbeats/heartbeats.module.js';
import { AuthModule } from './auth/auth.module.js';
import { HttpModule } from './http/http.module.js';
import { createLoggerModule } from './logging/logger.module.js';
import { PresenceModule } from './presence/presence.module.js';
import { type Clock, ClockModule } from './time/clock.js';
import { UsersModule } from './users/users.module.js';

@Module({})
export class AppModule {
  static forRoot(env: Env, clock?: Clock): DynamicModule {
    return {
      module: AppModule,
      imports: [
        ConfigModule.forRoot(env),
        ClockModule.forRoot(clock),
        createLoggerModule(env),
        HttpModule,
        HealthModule,
        DevicesModule,
        HeartbeatsModule,
        PresenceModule,
        AuthModule,
        UsersModule,
        AlertsModule,
      ],
    };
  }
}
