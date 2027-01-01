import { Injectable, Logger } from '@nestjs/common';
import { CommandSigner, type PublicSigningKey } from '../commands/command-signer.js';
import { DomainError } from '../http/domain-error.js';
import { DevicesRepository, type NewDevice } from './devices.repository.js';
import { DEVICE_CREDENTIAL_PREFIX, generateSecret, hashSecret } from './secrets.js';

export class InvalidEnrollmentTokenError extends DomainError {
  readonly kind = 'unauthenticated';

  constructor() {
    // Doesn't say which: "expired" would confirm to an attacker that a token was once real.
    super('The enrollment token is invalid, expired or already used');
  }
}

export interface EnrollmentResult {
  deviceId: string;
  /** Shown only once: the server keeps just its hash. */
  credential: string;
  /**
   * The key commands are signed with. The agent pins it: trust comes from this one exchange, over
   * TLS and authorized by the single-use token, never from the command channel itself.
   */
  commandSigningKey: PublicSigningKey;
}

@Injectable()
export class EnrollmentService {
  private readonly logger = new Logger(EnrollmentService.name);

  constructor(
    private readonly devices: DevicesRepository,
    private readonly signer: CommandSigner,
  ) {}

  async enroll(
    enrollmentToken: string,
    device: Omit<NewDevice, 'credentialHash'>,
  ): Promise<EnrollmentResult> {
    const credential = generateSecret(DEVICE_CREDENTIAL_PREFIX);
    const enrolled = await this.devices.enroll(hashSecret(enrollmentToken), {
      ...device,
      credentialHash: hashSecret(credential),
    });
    if (enrolled === undefined) throw new InvalidEnrollmentTokenError();

    this.logger.log({ deviceId: enrolled.id, tenantId: enrolled.tenantId }, 'Device enrolled');
    return { deviceId: enrolled.id, credential, commandSigningKey: this.signer.publicKey };
  }
}
