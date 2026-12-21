import { Module } from '@nestjs/common';
import { DatabaseModule } from '../database/database.module.js';
import { DevicesRepository } from './devices.repository.js';
import { EnrollmentController } from './enrollment.controller.js';
import { EnrollmentService } from './enrollment.service.js';

@Module({
  imports: [DatabaseModule],
  controllers: [EnrollmentController],
  providers: [DevicesRepository, EnrollmentService],
})
export class DevicesModule {}
