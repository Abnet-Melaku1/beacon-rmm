import { type DynamicModule, Module } from '@nestjs/common';
import { ConfigModule } from './config/config.module.js';
import type { Env } from './config/env.js';
import { DevicesModule } from './devices/devices.module.js';
import { HealthModule } from './health/health.module.js';
import { HeartbeatsModule } from './heartbeats/heartbeats.module.js';
import { HttpModule } from './http/http.module.js';
import { createLoggerModule } from './logging/logger.module.js';

@Module({})
export class AppModule {
  static forRoot(env: Env): DynamicModule {
    return {
      module: AppModule,
      imports: [
        ConfigModule.forRoot(env),
        createLoggerModule(env),
        HttpModule,
        HealthModule,
        DevicesModule,
        HeartbeatsModule,
      ],
    };
  }
}
