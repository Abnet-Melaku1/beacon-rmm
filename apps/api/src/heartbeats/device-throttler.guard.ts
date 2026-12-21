import { Injectable } from '@nestjs/common';
import { ThrottlerGuard } from '@nestjs/throttler';
import type { FastifyRequest } from 'fastify';
import { getAuthenticatedDevice } from '../devices/device-auth.guard.js';

/** Counts per device, not per address: hundreds of devices can share one office address. */
@Injectable()
export class DeviceThrottlerGuard extends ThrottlerGuard {
  protected override getTracker(request: FastifyRequest): Promise<string> {
    return Promise.resolve(getAuthenticatedDevice(request).id);
  }
}
