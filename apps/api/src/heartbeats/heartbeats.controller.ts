import { Body, Controller, HttpCode, HttpStatus, Post, UseGuards } from '@nestjs/common';
import { CurrentDevice, DeviceAuthGuard } from '../devices/device-auth.guard.js';
import type { DeviceIdentity } from '../devices/devices.repository.js';
import { DeviceThrottlerGuard } from './device-throttler.guard.js';
import { HeartbeatQueue } from './heartbeat.queue.js';
import { type Heartbeat, heartbeatSchema } from './heartbeat.schema.js';

@Controller('v1/heartbeats')
// Order matters: the throttler counts per device, so the device must be known first.
@UseGuards(DeviceAuthGuard, DeviceThrottlerGuard)
export class HeartbeatsController {
  constructor(private readonly queue: HeartbeatQueue) {}

  /** 202, not 201: the heartbeat is safely queued, but not in the database yet. */
  @Post()
  @HttpCode(HttpStatus.ACCEPTED)
  async create(
    @CurrentDevice() device: DeviceIdentity,
    @Body({ schema: heartbeatSchema }) heartbeat: Heartbeat,
  ): Promise<void> {
    await this.queue.enqueue({
      ...heartbeat,
      tenantId: device.tenantId,
      deviceId: device.id,
      receivedAt: new Date().toISOString(),
    });
  }
}
