import { type DynamicModule, Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module.js';
import {
  defaultLiveUpdatesOptions,
  LIVE_UPDATES_OPTIONS,
  type LiveUpdatesOptions,
} from './live-updates.options.js';
import { LiveUpdatesGateway } from './live-updates.gateway.js';
import { TenantEventHub } from './tenant-event-hub.js';

/** Runs in the API process. Needs ClockModule and the WsAdapter (see app.ts). */
@Module({})
export class LiveUpdatesModule {
  static forRoot(overrides: Partial<LiveUpdatesOptions> = {}): DynamicModule {
    return {
      module: LiveUpdatesModule,
      imports: [AuthModule],
      providers: [
        {
          provide: LIVE_UPDATES_OPTIONS,
          useValue: { ...defaultLiveUpdatesOptions(), ...overrides },
        },
        TenantEventHub,
        LiveUpdatesGateway,
      ],
    };
  }
}
