import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module.js';
import { DatabaseModule } from '../database/database.module.js';
import { AlertRulesController } from './alert-rules.controller.js';
import { AlertRulesRepository } from './alert-rules.repository.js';
import { AlertsController } from './alerts.controller.js';
import { AlertsRepository } from './alerts.repository.js';

/** The HTTP side of alerting. The evaluator runs in the worker process: see AlertEvaluationModule. */
@Module({
  imports: [AuthModule, DatabaseModule],
  controllers: [AlertRulesController, AlertsController],
  providers: [AlertRulesRepository, AlertsRepository],
})
export class AlertsModule {}
