import { type DynamicModule, Module } from '@nestjs/common';
import { DatabaseModule } from '../database/database.module.js';
import { EventsModule } from '../events/events.module.js';
import { HeartbeatStream } from './heartbeat-stream.js';
import {
  defaultIngestionOptions,
  INGESTION_OPTIONS,
  type IngestionOptions,
} from './ingestion.options.js';
import { IngestionWorker } from './ingestion.worker.js';
import { MetricsRepository } from './metrics.repository.js';

@Module({})
export class IngestionModule {
  static forRoot(overrides: Partial<IngestionOptions> = {}): DynamicModule {
    return {
      module: IngestionModule,
      imports: [DatabaseModule, EventsModule],
      providers: [
        { provide: INGESTION_OPTIONS, useValue: { ...defaultIngestionOptions(), ...overrides } },
        HeartbeatStream,
        MetricsRepository,
        IngestionWorker,
      ],
    };
  }
}
