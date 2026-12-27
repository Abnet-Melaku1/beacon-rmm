import { type INestApplicationContext, Module } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { Logger } from 'nestjs-pino';
import { AlertEvaluationModule } from './alerts/evaluation/alert-evaluation.module.js';
import type { AlertEvaluationOptions } from './alerts/evaluation/alert-evaluation.options.js';
import { ConfigModule } from './config/config.module.js';
import type { Env } from './config/env.js';
import { IngestionModule } from './ingestion/ingestion.module.js';
import type { IngestionOptions } from './ingestion/ingestion.options.js';
import { createLoggerModule } from './logging/logger.module.js';
import { type Clock, ClockModule } from './time/clock.js';

export interface WorkerOptions {
  ingestion?: Partial<IngestionOptions>;
  alertEvaluation?: Partial<AlertEvaluationOptions>;
  clock?: Clock;
}

@Module({})
class WorkerModule {}

/**
 * The worker runs as its own process, without HTTP, so it can be scaled and restarted
 * independently of the API. It ingests heartbeats and evaluates alert rules. Shared by worker.ts
 * and the tests.
 */
export async function createWorker(
  env: Env,
  options: WorkerOptions = {},
): Promise<INestApplicationContext> {
  const worker = await NestFactory.createApplicationContext(
    {
      module: WorkerModule,
      imports: [
        ConfigModule.forRoot(env),
        ClockModule.forRoot(options.clock),
        createLoggerModule(env),
        IngestionModule.forRoot(options.ingestion),
        AlertEvaluationModule.forRoot(options.alertEvaluation),
      ],
    },
    // eslint-disable-next-line @typescript-eslint/no-unsafe-class-instance-assignment -- Nest types this plain options object as a class.
    { bufferLogs: true },
  );
  worker.useLogger(worker.get(Logger));
  worker.enableShutdownHooks();
  return worker;
}
