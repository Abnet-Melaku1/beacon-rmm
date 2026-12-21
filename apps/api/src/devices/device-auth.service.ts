import { Injectable } from '@nestjs/common';
import { DomainError } from '../http/domain-error.js';
import { type DeviceIdentity, DevicesRepository } from './devices.repository.js';
import { DEVICE_CREDENTIAL_PREFIX, hashSecret } from './secrets.js';

export class InvalidDeviceCredentialError extends DomainError {
  readonly kind = 'unauthenticated';

  constructor() {
    super('The device credential is missing or invalid');
  }
}

@Injectable()
export class DeviceAuthService {
  constructor(private readonly devices: DevicesRepository) {}

  async authenticate(credential: string | undefined): Promise<DeviceIdentity> {
    // The prefix check answers obvious garbage without a database query.
    if (!credential?.startsWith(DEVICE_CREDENTIAL_PREFIX)) throw new InvalidDeviceCredentialError();

    const device = await this.devices.findByCredentialHash(hashSecret(credential));
    if (device === undefined) throw new InvalidDeviceCredentialError();
    return device;
  }
}
