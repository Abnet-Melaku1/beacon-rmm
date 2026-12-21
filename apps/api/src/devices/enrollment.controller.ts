import { Body, Controller, Header, Headers, Post, UseGuards } from '@nestjs/common';
import { ThrottlerGuard } from '@nestjs/throttler';
import { z } from 'zod';
import { DEVICE_OPERATING_SYSTEMS } from '../database/schema.js';
import {
  type EnrollmentResult,
  EnrollmentService,
  InvalidEnrollmentTokenError,
} from './enrollment.service.js';

const enrollmentSchema = z.object({
  hostname: z
    .string()
    .min(1)
    .max(253)
    // Letters in any script, because Windows and macOS allow them; no spaces or control characters.
    .regex(/^[\p{L}\p{M}\p{N}._-]+$/u, 'Must contain only letters, digits, ".", "_" and "-"'),
  os: z.enum(DEVICE_OPERATING_SYSTEMS),
});

@Controller('v1/enrollments')
@UseGuards(ThrottlerGuard)
export class EnrollmentController {
  constructor(private readonly enrollment: EnrollmentService) {}

  // The token travels in the Authorization header, which the request logger already redacts.
  @Post()
  @Header('Cache-Control', 'no-store')
  async create(
    @Headers('authorization') authorization: string | undefined,
    @Body({ schema: enrollmentSchema }) device: z.infer<typeof enrollmentSchema>,
  ): Promise<EnrollmentResult> {
    const token = parseBearerToken(authorization);
    if (token === undefined) throw new InvalidEnrollmentTokenError();
    return this.enrollment.enroll(token, device);
  }
}

function parseBearerToken(authorization = ''): string | undefined {
  return /^Bearer ([\w-]+)$/i.exec(authorization)?.[1];
}
