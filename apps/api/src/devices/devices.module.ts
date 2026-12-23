import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module.js';
import { DatabaseModule } from '../database/database.module.js';
import { PresenceModule } from '../presence/presence.module.js';
import { DeviceListRepository } from './device-list.repository.js';
import { DeviceAuthService } from './device-auth.service.js';
import { DevicesController } from './devices.controller.js';
import { DevicesRepository } from './devices.repository.js';
import { EnrollmentController } from './enrollment.controller.js';
import { EnrollmentService } from './enrollment.service.js';

@Module({
  imports: [AuthModule, DatabaseModule, PresenceModule],
  controllers: [DevicesController, EnrollmentController],
  providers: [DeviceListRepository, DevicesRepository, DeviceAuthService, EnrollmentService],
  exports: [DeviceAuthService],
})
export class DevicesModule {}
