import {
  type CanActivate,
  createParamDecorator,
  type ExecutionContext,
  Injectable,
} from '@nestjs/common';
import type { FastifyRequest } from 'fastify';
import { parseBearerToken } from '../http/bearer-token.js';
import { DeviceAuthService } from './device-auth.service.js';
import type { DeviceIdentity } from './devices.repository.js';

type DeviceRequest = FastifyRequest & { device?: DeviceIdentity };

@Injectable()
export class DeviceAuthGuard implements CanActivate {
  constructor(private readonly deviceAuth: DeviceAuthService) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context.switchToHttp().getRequest<DeviceRequest>();
    request.device = await this.deviceAuth.authenticate(
      parseBearerToken(request.headers.authorization),
    );
    return true;
  }
}

/** The device proven by its credential. Never take a device or tenant id from the request body. */
export function getAuthenticatedDevice(request: DeviceRequest): DeviceIdentity {
  if (request.device === undefined) throw new Error('DeviceAuthGuard is missing on this route');
  return request.device;
}

export const CurrentDevice = createParamDecorator((_data: unknown, context: ExecutionContext) =>
  getAuthenticatedDevice(context.switchToHttp().getRequest<DeviceRequest>()),
);
