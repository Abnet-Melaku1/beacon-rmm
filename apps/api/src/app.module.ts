import { type DynamicModule, Module } from '@nestjs/common';
import { AgentChannelModule } from './agent-channel/agent-channel.module.js';
import type { AgentChannelOptions } from './agent-channel/agent-channel.options.js';
import { AlertsModule } from './alerts/alerts.module.js';
import { AuditModule } from './audit/audit.module.js';
import { CommandsModule } from './commands/commands.module.js';
import { ConfigModule } from './config/config.module.js';
import type { Env } from './config/env.js';
import { DevicesModule } from './devices/devices.module.js';
import { HealthModule } from './health/health.module.js';
import { HeartbeatsModule } from './heartbeats/heartbeats.module.js';
import { AuthModule } from './auth/auth.module.js';
import { HttpModule } from './http/http.module.js';
import { LiveUpdatesModule } from './live-updates/live-updates.module.js';
import type { LiveUpdatesOptions } from './live-updates/live-updates.options.js';
import { createLoggerModule } from './logging/logger.module.js';
import { PresenceModule } from './presence/presence.module.js';
import { type Clock, ClockModule } from './time/clock.js';
import { UsersModule } from './users/users.module.js';

export interface AppOptions {
  clock?: Clock;
  liveUpdates?: Partial<LiveUpdatesOptions>;
  agentChannel?: Partial<AgentChannelOptions>;
}

@Module({})
export class AppModule {
  static forRoot(env: Env, { clock, liveUpdates, agentChannel }: AppOptions = {}): DynamicModule {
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
        CommandsModule,
        AuditModule,
        LiveUpdatesModule.forRoot(liveUpdates),
        AgentChannelModule.forRoot(agentChannel),
      ],
    };
  }
}
