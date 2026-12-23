import { createHash, randomBytes } from 'node:crypto';

const SECRET_BYTES = 32;

// The prefix tells people and secret scanners what a leaked value is.
export const ENROLLMENT_TOKEN_PREFIX = 'bcn_enroll_';
export const DEVICE_CREDENTIAL_PREFIX = 'bcn_device_';
export const REFRESH_TOKEN_PREFIX = 'bcn_refresh_';

type SecretPrefix =
  typeof ENROLLMENT_TOKEN_PREFIX | typeof DEVICE_CREDENTIAL_PREFIX | typeof REFRESH_TOKEN_PREFIX;

export function generateSecret(prefix: SecretPrefix): string {
  return prefix + randomBytes(SECRET_BYTES).toString('base64url');
}

/**
 * Plain SHA-256 is enough because these secrets have 256 random bits: guessing is hopeless, however
 * fast the hash. Passwords are guessable, so they need a slow hash such as argon2id instead.
 */
export function hashSecret(secret: string): string {
  return createHash('sha256').update(secret).digest('hex');
}
