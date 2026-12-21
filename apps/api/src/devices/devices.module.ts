import { Module } from '@nestjs/common';
import { DatabaseModule } from '../database/database.module.js';
import { DeviceAuthService } from './device-auth.service.js';
import { DevicesRepository } from './devices.repository.js';
import { EnrollmentController } from './enrollment.controller.js';
import { EnrollmentService } from './enrollment.service.js';

@Module({
  imports: [DatabaseModule],
  controllers: [EnrollmentController],
  providers: [DevicesRepository, DeviceAuthService, EnrollmentService],
  exports: [DeviceAuthService],
})
export class DevicesModule {}
