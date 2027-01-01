import {
  createHash,
  createPrivateKey,
  createPublicKey,
  type KeyObject,
  randomBytes,
  sign,
} from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import type { CommandShell } from '@beacon/shared';
import { ENV } from '../config/config.module.js';
import type { Env } from '../config/env.js';

/**
 * Prefixed to every signed message, so a signature made here can never be passed off as one for
 * another message type or protocol version that happens to have the same bytes.
 */
export const COMMAND_SIGNATURE_CONTEXT = 'beacon-command-v1\n';

/** What the agent needs to run the command, and to decide whether it may. */
export interface CommandPayload {
  version: 1;
  commandId: string;
  tenantId: string;
  deviceId: string;
  shell: CommandShell;
  script: string;
  timeoutSeconds: number;
  issuedAt: string;
  expiresAt: string;
  /** Random per command: with the id, lets the agent refuse a replay (slice 3.4). */
  nonce: string;
}

/**
 * Signed bytes, not a signed object: `payload` is the exact JSON string that was signed. The agent
 * verifies those bytes and only then parses them, so no two sides ever have to serialize JSON the
 * same way (key order, spacing, number formats) for a signature to check.
 */
export interface SignedCommand {
  payload: string;
  /** Base64 Ed25519 signature over COMMAND_SIGNATURE_CONTEXT + payload. */
  signature: string;
  keyId: string;
}

export interface PublicSigningKey {
  keyId: string;
  /** Base64 of the raw 32-byte Ed25519 public key. */
  publicKey: string;
}

export class MissingSigningKeyError extends Error {
  constructor() {
    super('COMMAND_SIGNING_KEY is not set: the API cannot sign commands');
  }
}

@Injectable()
export class CommandSigner {
  private readonly privateKey: KeyObject;
  readonly publicKey: PublicSigningKey;

  constructor(@Inject(ENV) env: Env) {
    // Fails at startup, not at the first command: a missing key is a deployment error.
    if (env.COMMAND_SIGNING_KEY === undefined) throw new MissingSigningKeyError();
    this.privateKey = createPrivateKey({
      key: Buffer.from(env.COMMAND_SIGNING_KEY, 'base64'),
      format: 'der',
      type: 'pkcs8',
    });
    // The raw key is the last 32 bytes of its SPKI encoding (a fixed 12-byte header before it).
    const raw = createPublicKey(this.privateKey)
      .export({ format: 'der', type: 'spki' })
      .subarray(-32);
    this.publicKey = {
      // Names the key, so agents can trust a new one alongside the old during a rotation.
      keyId: createHash('sha256').update(raw).digest('base64url').slice(0, 16),
      publicKey: raw.toString('base64'),
    };
  }

  sign(command: Omit<CommandPayload, 'version' | 'nonce'>): SignedCommand {
    const payload = JSON.stringify({
      version: 1,
      ...command,
      nonce: randomBytes(16).toString('base64url'),
    } satisfies CommandPayload);
    // Ed25519 takes no digest algorithm: null, not 'sha256'.
    const signature = sign(null, Buffer.from(COMMAND_SIGNATURE_CONTEXT + payload), this.privateKey);
    return { payload, signature: signature.toString('base64'), keyId: this.publicKey.keyId };
  }
}
