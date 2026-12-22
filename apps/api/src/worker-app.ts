import { type INestApplicationContext, Module } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { Logger } from 'nestjs-pino';
import { ConfigModule } from './config/config.module.js';
import type { Env } from './config/env.js';
import { IngestionModule } from './ingestion/ingestion.module.js';
import type { IngestionOptions } from './ingestion/ingestion.options.js';
import { createLoggerModule } from './logging/logger.module.js';

@Module({})
class WorkerModule {}

/**
 * The ingestion worker runs as its own process, without HTTP, so it can be scaled and restarted
 * independently of the API. Shared by worker.ts and the tests.
 */
export async function createWorker(
  env: Env,
  options: Partial<IngestionOptions> = {},
): Promise<INestApplicationContext> {
  const worker = await NestFactory.createApplicationContext(
    {
      module: WorkerModule,
      imports: [
        ConfigModule.forRoot(env),
        createLoggerModule(env),
        IngestionModule.forRoot(options),
      ],
    },
    // eslint-disable-next-line @typescript-eslint/no-unsafe-class-instance-assignment -- Nest types this plain options object as a class.
    { bufferLogs: true },
  );
  worker.useLogger(worker.get(Logger));
  worker.enableShutdownHooks();
  return worker;
}
