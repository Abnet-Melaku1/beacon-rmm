import { type DynamicModule, Module } from '@nestjs/common';
import { DatabaseModule } from '../../database/database.module.js';
import {
  ALERT_EVALUATION_OPTIONS,
  type AlertEvaluationOptions,
  defaultAlertEvaluationOptions,
} from './alert-evaluation.options.js';
import { AlertEvaluationRepository } from './alert-evaluation.repository.js';
import { AlertEvaluator } from './alert-evaluator.js';

/** Runs in the worker process, next to ingestion. Needs ClockModule. */
@Module({})
export class AlertEvaluationModule {
  static forRoot(overrides: Partial<AlertEvaluationOptions> = {}): DynamicModule {
    return {
      module: AlertEvaluationModule,
      imports: [DatabaseModule],
      providers: [
        {
          provide: ALERT_EVALUATION_OPTIONS,
          useValue: { ...defaultAlertEvaluationOptions(), ...overrides },
        },
        AlertEvaluationRepository,
        AlertEvaluator,
      ],
    };
  }
}
