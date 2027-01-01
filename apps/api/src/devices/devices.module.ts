import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module.js';
import { CommandSigningModule } from '../commands/command-signing.module.js';
import { DatabaseModule } from '../database/database.module.js';
import { PresenceModule } from '../presence/presence.module.js';
import { DeviceListRepository } from './device-list.repository.js';
import { DeviceAuthService } from './device-auth.service.js';
import { DeviceMetricsController } from './device-metrics.controller.js';
import { DevicesController } from './devices.controller.js';
import { DevicesRepository } from './devices.repository.js';
import { EnrollmentController } from './enrollment.controller.js';
import { EnrollmentService } from './enrollment.service.js';
import { MetricHistoryRepository } from './metric-history.repository.js';

@Module({
  imports: [AuthModule, CommandSigningModule, DatabaseModule, PresenceModule],
  controllers: [DevicesController, DeviceMetricsController, EnrollmentController],
  providers: [
    DeviceListRepository,
    DevicesRepository,
    DeviceAuthService,
    EnrollmentService,
    MetricHistoryRepository,
  ],
  exports: [DeviceAuthService],
})
export class DevicesModule {}
