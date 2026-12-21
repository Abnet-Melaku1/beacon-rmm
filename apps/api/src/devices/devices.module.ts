import { Module } from '@nestjs/common';
import { minutes, ThrottlerModule } from '@nestjs/throttler';
import { DatabaseModule } from '../database/database.module.js';
import { DevicesRepository } from './devices.repository.js';
import { EnrollmentController } from './enrollment.controller.js';
import { EnrollmentService } from './enrollment.service.js';

// Per IP address. Tokens can't be guessed, so this only protects the database from floods. It must
// stay generous: a whole office enrolling its machines shares one public address.
const ENROLLMENT_LIMIT = { ttl: minutes(1), limit: 60 };

@Module({
  imports: [DatabaseModule, ThrottlerModule.forRoot([ENROLLMENT_LIMIT])],
  controllers: [EnrollmentController],
  providers: [DevicesRepository, EnrollmentService],
})
export class DevicesModule {}
